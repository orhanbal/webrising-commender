package app.wecommander.mobile

import android.content.ClipData
import android.content.ClipboardManager
import android.widget.Toast
import androidx.annotation.StringRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle

private val ContainerGap = 16.dp

@StringRes
fun containerStateLabel(state: ContainerState): Int = when (state) {
    ContainerState.Running -> R.string.container_state_running
    ContainerState.Exited, ContainerState.Dead -> R.string.container_state_stopped
    ContainerState.Restarting -> R.string.container_state_restarting
    ContainerState.Paused -> R.string.container_state_paused
    ContainerState.Created -> R.string.container_state_created
    ContainerState.Removing -> R.string.container_state_removing
    ContainerState.Unknown -> R.string.container_state_unknown
}

@StringRes
private fun actionLabel(action: ContainerAction): Int = when (action) {
    ContainerAction.Start -> R.string.container_start
    ContainerAction.Stop -> R.string.container_stop
    ContainerAction.Restart -> R.string.container_restart
}

@StringRes
private fun actionConfirmText(action: ContainerAction): Int = when (action) {
    ContainerAction.Start -> R.string.container_confirm_start
    ContainerAction.Stop -> R.string.container_confirm_stop
    ContainerAction.Restart -> R.string.container_confirm_restart
}

private fun stateColor(state: ContainerState, muted: Color): Color = when (state) {
    ContainerState.Running -> Brand.Success
    ContainerState.Restarting -> Brand.Warning
    ContainerState.Dead -> Brand.Danger
    else -> muted
}

private fun healthColor(health: ContainerHealth): Color = when (health) {
    ContainerHealth.Healthy -> Brand.Success
    ContainerHealth.Unhealthy -> Brand.Danger
    ContainerHealth.Starting -> Brand.Warning
}

/**
 * Konteynerler: one agent device's or shared SSH server's ([ref]) Docker containers, grouped by compose project, refreshed
 * every 10 s while shown (the poll stops when the screen closes or the app goes to the
 * background). Loglar for everyone; an admin starts, stops or restarts a container after a
 * confirmation naming it
 * (not on an SSH server shared read-only: a line says so instead).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ContainersScreen(
    ref: PermissionRef,
    state: UiState,
    containers: ContainersState,
    modifier: Modifier,
    model: AppModel,
) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle, ref) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { model.runContainers(ref) }
    }
    var confirm by remember { mutableStateOf<Pair<ContainerInfo, ContainerAction>?>(null) }
    val current = containers.ref == ref
    val subject = HostSubject(ref, readonly = current && containers.readonly)
    val isAdmin = canUpdateRole(state.me?.role) && subject.allowsActions
    val list = if (current) containers.list else null
    val groups = list?.let(::groupContainers).orEmpty()
    val muted = MaterialTheme.colorScheme.onSurfaceVariant

    PullToRefreshBox(
        isRefreshing = containers.refreshing, onRefresh = { model.refreshContainers(ref) },
        modifier = modifier.fillMaxSize(),
    ) {
        LazyColumn(
            Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = ContainerGap, end = ContainerGap, top = 8.dp, bottom = ContainerGap),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (subject.readonly) {
                item(key = "readonly") {
                    Text(stringResource(R.string.ssh_readonly_notice), color = Brand.Accent, style = MaterialTheme.typography.bodySmall)
                }
            }
            when {
                !current || !containers.loaded -> item(key = "loading") {
                    Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                }
                containers.error != null -> item(key = "error") {
                    // Also a Windows or macOS device: the agent's own reason, as the empty state.
                    Text(
                        containers.error, color = Brand.Warning, style = MaterialTheme.typography.bodyMedium,
                        modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                    )
                }
                list == null -> {}
                !list.dockerInstalled -> item(key = "no-docker") {
                    Text(
                        stringResource(R.string.containers_no_docker), color = muted,
                        modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                    )
                }
                else -> {
                    item(key = "summary") { SummaryLine(list) }
                    daemonErrors(list).forEachIndexed { index, text ->
                        item(key = "daemon-error-$index") {
                            Text(text, color = Brand.Warning, style = MaterialTheme.typography.bodySmall)
                        }
                    }
                    if (list.truncated) {
                        item(key = "truncated") {
                            Text(stringResource(R.string.containers_truncated), color = Brand.Warning, style = MaterialTheme.typography.bodySmall)
                        }
                    }
                    if (groups.isEmpty()) {
                        item(key = "empty") {
                            Text(
                                stringResource(R.string.containers_empty), color = muted,
                                modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                            )
                        }
                    }
                    groups.forEach { group ->
                        item(key = "group:${group.key}") {
                            val title = group.project ?: stringResource(R.string.containers_other)
                            Text(
                                listOfNotNull(group.daemonLabel, title).joinToString(" · "),
                                style = MaterialTheme.typography.titleSmall, color = Brand.Accent,
                                modifier = Modifier.padding(top = 8.dp),
                            )
                        }
                        items(group.containers, key = { "${it.daemon}:${it.id}" }) { container ->
                            ContainerRow(
                                container, isAdmin = isAdmin, busy = container.id in containers.busy,
                                onLogs = { model.openContainerLogs(ref, container) },
                                onAction = { confirm = container to it },
                            )
                        }
                    }
                }
            }
        }
    }

    confirm?.let { (container, action) ->
        val verb = stringResource(actionLabel(action))
        AlertDialog(
            onDismissRequest = { confirm = null },
            title = { Text(stringResource(R.string.container_confirm_title, verb, container.label)) },
            text = { Text(stringResource(actionConfirmText(action))) },
            confirmButton = {
                TextButton(onClick = { confirm = null; model.containerAction(ref, container, action) }) {
                    Text(verb, color = if (action == ContainerAction.Start) Brand.Accent else Brand.Danger)
                }
            },
            dismissButton = { TextButton(onClick = { confirm = null }) { Text(stringResource(R.string.cancel)) } },
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SummaryLine(list: ContainerList) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            summaryParts(list.summary).forEachIndexed { index, (part, count) ->
                if (index > 0) Text("·", style = MaterialTheme.typography.labelLarge, color = muted)
                Text(
                    stringResource(
                        when (part) {
                            SummaryPart.Running -> R.string.containers_summary_running
                            SummaryPart.Stopped -> R.string.containers_summary_stopped
                            SummaryPart.Unhealthy -> R.string.containers_summary_unhealthy
                            SummaryPart.Restarting -> R.string.containers_summary_restarting
                        },
                        count,
                    ),
                    style = MaterialTheme.typography.labelLarge,
                    color = if (part.warning) Brand.Warning else muted,
                )
            }
        }
        formatObservedAt(list.observedAt)?.let {
            Text(stringResource(R.string.containers_observed, it), style = MaterialTheme.typography.bodySmall, color = muted)
        }
    }
}

@Composable
private fun Badge(text: String, color: Color) {
    Text(
        text, style = MaterialTheme.typography.labelSmall, color = color,
        modifier = Modifier
            .background(color.copy(alpha = 0.14f), RoundedCornerShape(4.dp))
            .padding(horizontal = 6.dp, vertical = 1.dp),
    )
}

@Composable
private fun ContainerRow(
    container: ContainerInfo,
    isAdmin: Boolean,
    busy: Boolean,
    onLogs: () -> Unit,
    onAction: (ContainerAction) -> Unit,
) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Card(
        Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.medium,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    container.label, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Bold,
                    maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
                )
                Badge(stringResource(containerStateLabel(container.state)), stateColor(container.state, muted))
                container.health?.let { health ->
                    Badge(
                        stringResource(
                            when (health) {
                                ContainerHealth.Healthy -> R.string.container_health_healthy
                                ContainerHealth.Unhealthy -> R.string.container_health_unhealthy
                                ContainerHealth.Starting -> R.string.container_health_starting
                            },
                        ),
                        healthColor(health),
                    )
                }
            }
            if (container.image.isNotBlank()) {
                Text(
                    container.image, style = MaterialTheme.typography.bodySmall, color = muted, fontFamily = FontFamily.Monospace,
                    maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
            }
            val details = containerDetails(container) +
                listOfNotNull(container.restartCount?.takeIf { it > 0 }?.let { stringResource(R.string.container_restarts, it) })
            if (details.isNotEmpty()) {
                Text(details.joinToString(" · "), style = MaterialTheme.typography.bodySmall, color = muted)
            }
            Row(
                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                OutlinedButton(
                    onClick = onLogs, contentPadding = PaddingValues(horizontal = 12.dp, vertical = 2.dp),
                    modifier = Modifier.height(32.dp),
                ) { Text(stringResource(R.string.container_logs)) }
                if (isAdmin) {
                    containerActions(container.state).forEach { action ->
                        val danger = action != ContainerAction.Start
                        OutlinedButton(
                            onClick = { onAction(action) }, enabled = !busy,
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 2.dp),
                            border = BorderStroke(
                                1.dp,
                                if (!busy && danger) Brand.Danger else MaterialTheme.colorScheme.outlineVariant,
                            ),
                            modifier = Modifier.height(32.dp),
                        ) {
                            if (busy) CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp)
                            else Text(stringResource(actionLabel(action)), color = if (danger) Brand.Danger else Brand.Accent)
                        }
                    }
                }
            }
        }
    }
}

/** Loglar of one container: monospaced, scrolled to the end, with a tail choice and a line filter. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ContainerLogsScreen(logsState: ContainerLogsState, modifier: Modifier, model: AppModel) {
    val context = LocalContext.current
    val copied = stringResource(R.string.logs_copied)
    var query by rememberSaveable { mutableStateOf("") }
    val logs = logsState.logs
    val all = remember(logs?.text) { splitLogLines(logs?.text.orEmpty()) }
    val lines = remember(all, query) { filterLogLines(all, query) }
    val listState = rememberLazyListState()
    LaunchedEffect(lines.size, logs) {
        if (lines.isNotEmpty()) listState.scrollToItem(lines.size - 1)
    }
    val muted = MaterialTheme.colorScheme.onSurfaceVariant

    Column(modifier.fillMaxSize().padding(horizontal = ContainerGap), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(top = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            LogTails.forEach { tail ->
                FilterChip(
                    selected = logsState.tail == tail, onClick = { model.setContainerLogTail(tail) },
                    label = { Text(tail.toString()) },
                )
            }
            TextButton(
                onClick = {
                    context.getSystemService(ClipboardManager::class.java)
                        ?.setPrimaryClip(ClipData.newPlainText("WECOMMANDER", lines.joinToString("\n")))
                    Toast.makeText(context, copied, Toast.LENGTH_SHORT).show()
                },
                enabled = lines.isNotEmpty(),
            ) { Text(stringResource(R.string.logs_copy)) }
        }
        OutlinedTextField(
            value = query, onValueChange = { query = it }, singleLine = true,
            placeholder = { Text(stringResource(R.string.logs_filter)) },
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            modifier = Modifier.fillMaxWidth(),
        )
        if (logs?.truncated == true) {
            Text(stringResource(R.string.logs_truncated), color = muted, style = MaterialTheme.typography.bodySmall)
        }
        PullToRefreshBox(
            isRefreshing = logsState.loading && logs != null, onRefresh = { model.loadContainerLogs() },
            modifier = Modifier.fillMaxWidth().weight(1f),
        ) {
            when {
                logsState.error != null -> Text(
                    logsState.error, color = Brand.Warning, style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                )
                logs == null -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                lines.isEmpty() -> Text(
                    stringResource(if (all.isEmpty()) R.string.logs_empty else R.string.logs_no_match), color = muted,
                    modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                )
                else -> LazyColumn(Modifier.fillMaxSize(), state = listState, contentPadding = PaddingValues(bottom = ContainerGap)) {
                    items(lines.size) { index ->
                        Text(
                            lines[index], style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace,
                            color = if (lines[index].contains("[stderr]")) Brand.Warning else MaterialTheme.colorScheme.onSurface,
                        )
                    }
                }
            }
        }
    }
}
