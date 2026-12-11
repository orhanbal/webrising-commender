package app.wecommander.mobile

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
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
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle

private val ProcessGap = 16.dp

/**
 * Süreçler: one device's processes, sorted and searchable, refreshed every 5 s while shown
 * (the poll stops when the screen closes or the app goes to the background). An admin ends a
 * process (and its children) after a confirmation naming it.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ProcessesScreen(
    deviceId: String,
    state: UiState,
    processes: ProcessesState,
    modifier: Modifier,
    model: AppModel,
    /** Opened from an İzleme card whose agent cannot end a process safely: every Sonlandır is disabled. */
    killBlocked: Boolean = false,
) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle, deviceId) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { model.runProcesses(deviceId) }
    }
    var sortName by rememberSaveable { mutableStateOf(ProcessSort.Cpu.name) }
    val sort = ProcessSort.parse(sortName)
    var query by rememberSaveable { mutableStateOf("") }
    var confirm by remember { mutableStateOf<ProcessInfo?>(null) }
    val current = processes.deviceId == deviceId
    val canKill = canUpdateRole(state.me?.role)
    val visible = if (current) visibleProcesses(processes.items, sort, query) else emptyList()
    val now = rememberNow()
    val ago = agoTexts()

    PullToRefreshBox(
        isRefreshing = processes.refreshing, onRefresh = { model.refreshProcesses(deviceId) },
        modifier = modifier.fillMaxSize(),
    ) {
        LazyColumn(
            Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = ProcessGap, end = ProcessGap, top = 8.dp, bottom = ProcessGap),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            item(key = "controls") {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(
                        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        ProcessSort.entries.forEach { value ->
                            FilterChip(
                                selected = sort == value, onClick = { sortName = value.name },
                                label = {
                                    Text(
                                        stringResource(
                                            when (value) {
                                                ProcessSort.Cpu -> R.string.processes_sort_cpu
                                                ProcessSort.Memory -> R.string.processes_sort_memory
                                                ProcessSort.Name -> R.string.processes_sort_name
                                            },
                                        ),
                                    )
                                },
                            )
                        }
                    }
                    OutlinedTextField(
                        value = query, onValueChange = { query = it }, singleLine = true,
                        placeholder = { Text(stringResource(R.string.processes_search)) },
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
            when {
                !current || !processes.loaded -> item(key = "loading") {
                    Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                }
                processes.error != null -> item(key = "error") {
                    Text(
                        processes.error, color = Brand.Warning, style = MaterialTheme.typography.bodyMedium,
                        modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                    )
                }
                else -> {
                    if (canKill && killBlocked) {
                        item(key = "kill-blocked") {
                            Text(
                                stringResource(R.string.processes_agent_outdated), color = Brand.Warning,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                    }
                    item(key = "count") {
                        Text(
                            if (query.isBlank()) pluralStringResource(R.plurals.processes_count, processes.items.size, processes.items.size)
                            else pluralStringResource(R.plurals.processes_count_filtered, processes.items.size, visible.size, processes.items.size),
                            style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    if (visible.isEmpty()) {
                        item(key = "no-match") {
                            Text(
                                stringResource(if (processes.items.isEmpty()) R.string.processes_empty else R.string.processes_no_match),
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                            )
                        }
                    }
                    items(visible, key = { "${it.pid}:${it.startTime ?: 0}" }) { process ->
                        ProcessRow(
                            process, formatStarted(process.startTime, now, ago),
                            canKill = canKill, blocked = killBlocked, killing = process.pid in processes.killing,
                            onKill = { confirm = process },
                        )
                    }
                }
            }
        }
    }

    confirm?.let { process ->
        AlertDialog(
            onDismissRequest = { confirm = null },
            title = { Text(stringResource(R.string.process_kill_title)) },
            text = { Text(stringResource(R.string.process_kill_confirm, process.label, process.pid)) },
            confirmButton = {
                TextButton(onClick = { confirm = null; model.killProcess(deviceId, process) }) {
                    Text(stringResource(R.string.process_kill), color = Brand.Danger)
                }
            },
            dismissButton = { TextButton(onClick = { confirm = null }) { Text(stringResource(R.string.cancel)) } },
        )
    }
}

@Composable
private fun ProcessRow(
    process: ProcessInfo,
    started: String?,
    canKill: Boolean,
    blocked: Boolean,
    killing: Boolean,
    onKill: () -> Unit,
) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val enabled = !killing && !blocked && process.canKill
    Card(
        Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.medium,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    process.label, style = MaterialTheme.typography.titleSmall,
                    maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
                )
                Text(
                    stringResource(R.string.processes_cpu_value, formatCpu(process.cpu)),
                    style = MaterialTheme.typography.labelLarge,
                    color = levelColor(percentLevel(process.cpu)).let { if (it == Brand.Accent) Brand.Text else it },
                )
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Column(Modifier.weight(1f)) {
                    Text(
                        listOfNotNull(
                            stringResource(R.string.processes_pid, process.pid),
                            formatMemory(process.memory),
                            process.user,
                        ).joinToString(" · "),
                        style = MaterialTheme.typography.bodySmall, color = muted, fontFamily = FontFamily.Monospace,
                        maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                    started?.let {
                        Text(stringResource(R.string.processes_started, it), style = MaterialTheme.typography.bodySmall, color = muted)
                    }
                }
                if (canKill) {
                    OutlinedButton(
                        onClick = onKill, enabled = enabled,
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 2.dp),
                        border = BorderStroke(1.dp, if (enabled) Brand.Danger else MaterialTheme.colorScheme.outlineVariant),
                        modifier = Modifier.height(32.dp),
                    ) {
                        if (killing) CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp)
                        else Text(stringResource(R.string.process_kill), color = if (enabled) Brand.Danger else muted)
                    }
                }
            }
        }
    }
}
