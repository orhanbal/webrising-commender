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

private val ServiceGap = 16.dp

@StringRes
fun serviceStatusLabel(status: ServiceStatus): Int = when (status) {
    ServiceStatus.Running -> R.string.service_status_running
    ServiceStatus.Active -> R.string.service_status_active
    ServiceStatus.Failed -> R.string.service_status_failed
    ServiceStatus.Transition -> R.string.service_status_transition
    ServiceStatus.Stopped -> R.string.service_status_stopped
    ServiceStatus.Paused -> R.string.service_status_paused
    ServiceStatus.Unknown -> R.string.container_state_unknown
}

/** The boot badge; on Windows the start type (Otomatik başlar, Elle başlatılır, Devre dışı). */
@StringRes
fun serviceBootLabel(boot: ServiceBoot, windows: Boolean = false): Int = when (boot) {
    ServiceBoot.Enabled -> if (windows) R.string.service_boot_automatic else R.string.service_boot_enabled
    ServiceBoot.Disabled -> if (windows) R.string.service_boot_disabled_windows else R.string.service_boot_disabled
    ServiceBoot.Masked -> R.string.service_boot_masked
    ServiceBoot.Manual -> R.string.service_boot_manual
}

/** The state named in "<unit>: <state>" after an action. */
@StringRes
fun serviceOutcomeLabel(outcome: ServiceOutcome, windows: Boolean = false): Int = when (outcome) {
    is ServiceOutcome.Run -> serviceStatusLabel(outcome.status)
    is ServiceOutcome.Boot -> serviceBootLabel(outcome.boot, windows)
}

/** The button; on Windows enable sets the start type to automatic, disable to disabled. */
@StringRes
fun serviceActionLabel(action: ServiceAction, windows: Boolean = false): Int = when (action) {
    ServiceAction.Start -> R.string.container_start
    ServiceAction.Stop -> R.string.container_stop
    ServiceAction.Restart -> R.string.container_restart
    ServiceAction.Enable -> if (windows) R.string.service_enable_windows else R.string.service_enable
    ServiceAction.Disable -> if (windows) R.string.service_disable_windows else R.string.service_disable
}

@StringRes
fun serviceActionConfirmText(action: ServiceAction, windows: Boolean = false): Int = when (action) {
    ServiceAction.Start -> R.string.service_confirm_start
    ServiceAction.Stop -> R.string.service_confirm_stop
    ServiceAction.Restart -> R.string.service_confirm_restart
    ServiceAction.Enable -> if (windows) R.string.service_confirm_enable_windows else R.string.service_confirm_enable
    ServiceAction.Disable -> if (windows) R.string.service_confirm_disable_windows else R.string.service_confirm_disable
}

/** Why nothing can be changed: the agent's rights (Windows: administrator). */
@StringRes
fun servicesNoPrivilegeLabel(windows: Boolean): Int =
    if (windows) R.string.services_no_privilege_windows else R.string.services_no_privilege

/**
 * The logs screen's title: "Olay Günlüğü — Spooler" for a Windows service, "Birleşik Günlük — org.nginx.nginx"
 * on a Mac, else "Loglar — nginx.service".
 */
@StringRes
fun serviceLogsTitle(unit: String, platform: String? = null): Int = when (serviceLogSource(unit, platform)) {
    ServiceLogSource.EventLog -> R.string.service_eventlog_title
    ServiceLogSource.UnifiedLog -> R.string.service_unifiedlog_title
    ServiceLogSource.Journal -> R.string.container_logs_title
}

/** Where a Windows service's or a Mac daemon's lines come from (under the title); null for a systemd unit. */
@StringRes
fun serviceLogsSource(unit: String, platform: String? = null): Int? = when (serviceLogSource(unit, platform)) {
    ServiceLogSource.EventLog -> R.string.service_eventlog_source
    ServiceLogSource.UnifiedLog -> R.string.service_unifiedlog_source
    ServiceLogSource.Journal -> null
}

@StringRes
private fun filterLabel(filter: ServiceFilter): Int = when (filter) {
    ServiceFilter.All -> R.string.services_filter_all
    ServiceFilter.Running -> R.string.services_filter_running
    ServiceFilter.Failed -> R.string.services_filter_failed
    ServiceFilter.Stopped -> R.string.services_filter_stopped
}

@StringRes
private fun windowLabel(minutes: Int): Int = when (minutes) {
    15 -> R.string.service_logs_15m
    60 -> R.string.service_logs_1h
    1440 -> R.string.service_logs_24h
    else -> R.string.service_logs_7d
}

@StringRes
private fun levelLabel(level: ServiceLogLevel): Int = when (level) {
    ServiceLogLevel.All -> R.string.service_logs_level_all
    ServiceLogLevel.Error -> R.string.service_logs_level_error
    ServiceLogLevel.Warning -> R.string.service_logs_level_warning
}

/** Stopping, restarting and turning off a boot start are shown in red. */
private fun isDanger(action: ServiceAction) = action == ServiceAction.Stop || action == ServiceAction.Restart || action == ServiceAction.Disable

private fun statusColor(status: ServiceStatus, muted: Color): Color = when (status) {
    ServiceStatus.Running -> Brand.Success
    ServiceStatus.Active -> Brand.Success.copy(alpha = 0.7f)
    ServiceStatus.Failed -> Brand.Danger
    ServiceStatus.Transition -> Brand.Warning
    else -> muted
}

@Composable
fun durationTexts() = DurationTexts(
    seconds = stringResource(R.string.duration_seconds),
    minutes = stringResource(R.string.duration_minutes),
    hours = stringResource(R.string.duration_hours),
    days = stringResource(R.string.duration_days),
)

/**
 * Servisler: one agent device's (systemd or Windows; [windowsDevice] from its platform) or shared SSH server's ([ref])
 * systemd services, refreshed every 10 s while shown (the poll
 * stops when the screen closes or the app goes to the background). Loglar for everyone; an
 * admin starts, stops, restarts or changes a service's boot start after a confirmation naming it. An SSH server reads Loglar
 * under its own base path like a device; one shared read-only has no actions (a line says so).
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun ServicesScreen(
    ref: PermissionRef,
    state: UiState,
    services: ServicesState,
    modifier: Modifier,
    model: AppModel,
    windowsDevice: Boolean = false,
) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle, ref) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { model.runServices(ref) }
    }
    var confirm by remember { mutableStateOf<Pair<ServiceUnit, ServiceAction>?>(null) }
    var filter by rememberSaveable { mutableStateOf(ServiceFilter.All) }
    var query by rememberSaveable { mutableStateOf("") }
    val current = services.ref == ref
    val subject = HostSubject(ref, readonly = current && services.readonly)
    val isAdmin = canUpdateRole(state.me?.role) && subject.allowsActions
    val list = if (current) services.list else null
    val visible = remember(list, filter, query) { list?.let { visibleServices(it.items, filter, query) }.orEmpty() }
    // Windows: start types and the administrator note in Windows' words.
    val windows = windowsDevice || list?.isWindows == true
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val texts = durationTexts()
    val now = System.currentTimeMillis()

    PullToRefreshBox(
        isRefreshing = services.refreshing, onRefresh = { model.refreshServices(ref) },
        modifier = modifier.fillMaxSize(),
    ) {
        LazyColumn(
            Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = ServiceGap, end = ServiceGap, top = 8.dp, bottom = ServiceGap),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (subject.readonly) {
                item(key = "readonly") {
                    Text(stringResource(R.string.ssh_readonly_notice), color = Brand.Accent, style = MaterialTheme.typography.bodySmall)
                }
            }
            when {
                !current || !services.loaded -> item(key = "loading") {
                    Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                }
                services.error != null -> item(key = "error") {
                    // Also a Windows or macOS device, or one without systemd: the agent's own reason, as the empty state.
                    Text(
                        services.error, color = Brand.Warning, style = MaterialTheme.typography.bodyMedium,
                        modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                    )
                }
                list == null -> {}
                else -> {
                    item(key = "summary") { ServicesSummary(list) }
                    if (!list.canChange && !subject.readonly) {
                        item(key = "no-privilege") {
                            Text(stringResource(servicesNoPrivilegeLabel(windows)), color = Brand.Warning, style = MaterialTheme.typography.bodySmall)
                        }
                    }
                    if (list.truncated) {
                        item(key = "truncated") {
                            Text(stringResource(R.string.services_truncated), color = Brand.Warning, style = MaterialTheme.typography.bodySmall)
                        }
                    }
                    item(key = "filters") {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                ServiceFilter.entries.forEach { f ->
                                    FilterChip(selected = filter == f, onClick = { filter = f }, label = { Text(stringResource(filterLabel(f))) })
                                }
                            }
                            OutlinedTextField(
                                value = query, onValueChange = { query = it }, singleLine = true,
                                placeholder = { Text(stringResource(R.string.services_search)) },
                                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                    if (visible.isEmpty()) {
                        item(key = "empty") {
                            Text(
                                stringResource(if (list.items.isEmpty()) R.string.services_empty else R.string.services_no_match),
                                color = muted, modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                            )
                        }
                    }
                    items(visible, key = { it.unit }) { unit ->
                        ServiceRow(
                            unit,
                            details = serviceDetails(unit, now, texts),
                            actions = serviceActions(unit, isAdmin, list.privilege),
                            windows = windows,
                            busy = unit.unit in services.busy,
                            onLogs = { model.openServiceLogs(ref, unit) },
                            onAction = { confirm = unit to it },
                        )
                    }
                }
            }
        }
    }

    confirm?.let { (unit, action) ->
        val verb = stringResource(serviceActionLabel(action, windows))
        AlertDialog(
            onDismissRequest = { confirm = null },
            title = { Text(stringResource(R.string.container_confirm_title, verb, unit.unit)) },
            text = { Text(stringResource(serviceActionConfirmText(action, windows))) },
            confirmButton = {
                TextButton(onClick = { confirm = null; model.serviceAction(ref, unit, action) }) {
                    Text(verb, color = if (isDanger(action)) Brand.Danger else Brand.Accent)
                }
            },
            dismissButton = { TextButton(onClick = { confirm = null }) { Text(stringResource(R.string.cancel)) } },
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ServicesSummary(list: ServiceList) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(
                stringResource(R.string.services_summary, list.summary.running, list.summary.total),
                style = MaterialTheme.typography.labelLarge, color = muted,
            )
            if (list.summary.failed > 0) {
                Text("·", style = MaterialTheme.typography.labelLarge, color = muted)
                Text(
                    stringResource(R.string.services_failed, list.summary.failed),
                    style = MaterialTheme.typography.labelLarge, color = Brand.Danger,
                )
            }
        }
        formatObservedAt(list.observedAt)?.let {
            Text(stringResource(R.string.containers_observed, it), style = MaterialTheme.typography.bodySmall, color = muted)
        }
    }
}

@Composable
private fun ServiceBadge(text: String, color: Color) {
    Text(
        text, style = MaterialTheme.typography.labelSmall, color = color, maxLines = 1,
        modifier = Modifier
            .background(color.copy(alpha = 0.14f), RoundedCornerShape(4.dp))
            .padding(horizontal = 6.dp, vertical = 1.dp),
    )
}

@Composable
private fun detailText(detail: ServiceDetail): String = when (detail) {
    is ServiceDetail.Pid -> stringResource(R.string.service_pid, detail.pid.toString())
    is ServiceDetail.Memory -> detail.text
    is ServiceDetail.Since -> stringResource(if (detail.started) R.string.service_started else R.string.service_changed, detail.duration)
    is ServiceDetail.Restarts -> stringResource(R.string.container_restarts, detail.count)
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ServiceRow(
    unit: ServiceUnit,
    details: List<ServiceDetail>,
    actions: List<ServiceAction>,
    busy: Boolean,
    windows: Boolean,
    onLogs: () -> Unit,
    onAction: (ServiceAction) -> Unit,
) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Card(
        Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.medium,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
                unit.label, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Bold,
                maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
            if (unit.description.isNotBlank()) {
                Text(
                    unit.description, style = MaterialTheme.typography.bodySmall, color = muted,
                    maxLines = 2, overflow = TextOverflow.Ellipsis,
                )
            }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                ServiceBadge(stringResource(serviceStatusLabel(unit.status)), statusColor(unit.status, muted))
                serviceBoot(unit.unitFileState, windows)?.let { boot ->
                    ServiceBadge(stringResource(serviceBootLabel(boot, windows)), if (boot == ServiceBoot.Masked) Brand.Warning else muted)
                }
                if (unit.protected) ServiceBadge(stringResource(R.string.service_protected), Brand.Accent)
            }
            if (details.isNotEmpty()) {
                Text(details.map { detailText(it) }.joinToString(" · "), style = MaterialTheme.typography.bodySmall, color = muted)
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
                actions.forEach { action ->
                    val danger = isDanger(action)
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
                        else Text(stringResource(serviceActionLabel(action, windows)), color = if (danger) Brand.Danger else Brand.Accent)
                    }
                }
            }
        }
    }
}

/** Loglar of one service: oldest at the top, scrolled to the end, with a time window, a level and a line filter. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ServiceLogsScreen(logsState: ServiceLogsState, modifier: Modifier, model: AppModel, platform: String? = null) {
    val context = LocalContext.current
    val copied = stringResource(R.string.logs_copied)
    var query by rememberSaveable { mutableStateOf("") }
    val logs = logsState.logs
    val all = logs?.entries.orEmpty()
    val entries = remember(all, query) { filterServiceLogs(all, query) }
    val listState = rememberLazyListState()
    val head = logs?.repeated.orEmpty().size + logs?.limitations.orEmpty().size + if (logs?.truncated == true) 1 else 0
    LaunchedEffect(entries.size, logs) {
        if (entries.isNotEmpty()) listState.scrollToItem(head + entries.size - 1)
    }
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val now = System.currentTimeMillis()

    Column(modifier.fillMaxSize().padding(horizontal = ServiceGap), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        // A Windows service's lines come from the Event Log, a Mac daemon's from the unified log, not a journal.
        val source = logsState.unit?.unit?.let { serviceLogsSource(it, platform) }
        if (source != null) {
            Text(
                stringResource(source), style = MaterialTheme.typography.bodySmall, color = muted,
                modifier = Modifier.padding(top = 8.dp),
            )
        }
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(top = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ServiceLogWindows.forEach { minutes ->
                FilterChip(
                    selected = logsState.sinceMinutes == minutes, onClick = { model.setServiceLogWindow(minutes) },
                    label = { Text(stringResource(windowLabel(minutes))) },
                )
            }
        }
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ServiceLogLevel.entries.forEach { level ->
                FilterChip(
                    selected = logsState.level == level, onClick = { model.setServiceLogLevel(level) },
                    label = { Text(stringResource(levelLabel(level))) },
                )
            }
            TextButton(onClick = { model.loadServiceLogs() }) { Text(stringResource(R.string.refresh)) }
            TextButton(
                onClick = {
                    context.getSystemService(ClipboardManager::class.java)
                        ?.setPrimaryClip(ClipData.newPlainText("WECOMMANDER", entries.joinToString("\n") { formatLogLine(it, now) }))
                    Toast.makeText(context, copied, Toast.LENGTH_SHORT).show()
                },
                enabled = entries.isNotEmpty(),
            ) { Text(stringResource(R.string.logs_copy)) }
        }
        OutlinedTextField(
            value = query, onValueChange = { query = it }, singleLine = true,
            placeholder = { Text(stringResource(R.string.logs_filter)) },
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            modifier = Modifier.fillMaxWidth(),
        )
        PullToRefreshBox(
            isRefreshing = logsState.loading && logs != null, onRefresh = { model.loadServiceLogs() },
            modifier = Modifier.fillMaxWidth().weight(1f),
        ) {
            when {
                logsState.error != null -> Text(
                    logsState.error, color = Brand.Warning, style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                )
                logs == null -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                else -> LazyColumn(Modifier.fillMaxSize(), state = listState, contentPadding = PaddingValues(bottom = ServiceGap)) {
                    items(logs.repeated) { r ->
                        Text(
                            stringResource(R.string.service_logs_repeated, r.count, r.sample),
                            style = MaterialTheme.typography.bodySmall, color = Brand.Warning, fontFamily = FontFamily.Monospace,
                        )
                    }
                    items(logs.limitations) { text ->
                        Text(text, style = MaterialTheme.typography.labelSmall, color = muted)
                    }
                    if (logs.truncated) {
                        item {
                            Text(stringResource(R.string.service_logs_truncated), style = MaterialTheme.typography.labelSmall, color = muted)
                        }
                    }
                    if (entries.isEmpty()) {
                        item {
                            Text(
                                stringResource(if (all.isEmpty()) R.string.logs_empty else R.string.logs_no_match), color = muted,
                                modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                            )
                        }
                    }
                    items(entries.size) { index ->
                        val entry = entries[index]
                        val color = when (logSeverity(entry.level)) {
                            LogSeverity.Error -> Brand.Danger
                            LogSeverity.Warning -> Brand.Warning
                            LogSeverity.Normal -> MaterialTheme.colorScheme.onSurface
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            val time = formatLogTime(entry.timeMs, now)
                            if (time.isNotEmpty()) {
                                Text(time, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, color = muted)
                            }
                            Text(entry.message, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, color = color)
                        }
                    }
                }
            }
        }
    }
}
