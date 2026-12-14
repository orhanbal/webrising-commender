package app.wecommander.mobile

import android.content.ClipData
import android.content.ClipboardManager
import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.material3.HorizontalDivider

private val MonitorGap = 16.dp

fun levelColor(level: Level): Color = when (level) {
    Level.Danger -> Brand.Danger
    Level.Warning -> Brand.Warning
    Level.Normal -> Brand.Accent
}

enum class MonitorSegment { Devices, Live }

/** İzleme: two segments, the device cards ("Cihazlar") and the live AI activity ("Canlı Akış"). */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MonitorScreen(
    state: UiState,
    monitor: MonitorState,
    live: LiveState,
    modifier: Modifier,
    model: AppModel,
    onProcesses: (String) -> Unit = {},
    /** Terminal and Dosyalar of an agent device or (an "ssh" card) its shared SSH server. */
    onTerminal: (PermissionRef) -> Unit = {},
    onFiles: (PermissionRef) -> Unit = {},
    onPermissions: (PermissionRef) -> Unit = {},
    /** Konteynerler and Servisler of an agent device or (an "ssh" card) its shared SSH server. */
    onContainers: (PermissionRef) -> Unit = {},
    onServices: (PermissionRef) -> Unit = {},
    /** Ağ ve güvenlik (read-only) of an agent device or (an "ssh" card) its shared SSH server. */
    onNetwork: (PermissionRef) -> Unit = {},
    /** Geçmiş (INF-15): the metric history of an agent device or (an "ssh" card) its shared SSH server. */
    onHistory: (PermissionRef) -> Unit = {},
    /** İşlemler (V2 B03) of one agent device or (an "ssh" card) its shared SSH server. */
    onOperations: (PermissionRef) -> Unit = {},
    /** Öneriler (P6b) of one agent device (a remediation proposal cannot target an SSH server). */
    onRemediations: (String) -> Unit = {},
) {
    var segment by rememberSaveable { mutableStateOf(MonitorSegment.Devices) }
    val progress = mergedProgress(state.devices, monitor.items)
    val running = runningUpdateCount(progress.values)
    Column(modifier.fillMaxSize()) {
        SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth().padding(horizontal = MonitorGap, vertical = 8.dp)) {
            MonitorSegment.entries.forEachIndexed { index, value ->
                SegmentedButton(
                    selected = segment == value,
                    onClick = { segment = value },
                    shape = SegmentedButtonDefaults.itemShape(index, MonitorSegment.entries.size),
                ) {
                    Text(
                        stringResource(
                            if (value == MonitorSegment.Devices) R.string.monitor_segment_devices else R.string.monitor_segment_live,
                        ),
                    )
                }
            }
        }
        if (running > 0) {
            Text(
                if (running == 1) stringResource(R.string.update_running_one) else stringResource(R.string.updates_running, running),
                color = Brand.Accent, style = MaterialTheme.typography.labelLarge,
                modifier = Modifier.padding(horizontal = MonitorGap, vertical = 2.dp),
            )
        }
        when (segment) {
            MonitorSegment.Devices -> MonitorDevices(
                state, monitor, progress, Modifier.weight(1f), model, onProcesses, onTerminal, onFiles, onPermissions,
                onContainers, onServices, onNetwork, onHistory, onOperations, onRemediations,
            )
            MonitorSegment.Live -> LiveActivityScreen(state, monitor, live, Modifier.weight(1f), model)
        }
    }
}

/** The update progress of every device: the fresher of the device list and the last health poll. */
fun mergedProgress(devices: List<Device>, items: List<FleetItem>): Map<String, UpdateProgress?> {
    val fleet = items.associate { it.id to it.update }
    val ids = devices.map { it.id } + items.map { it.id }
    val byDevice = devices.associate { it.id to it.update }
    return ids.distinct().associateWith { latestProgress(byDevice[it], fleet[it]) }
}

/** The device cards; polls every 5 s (3 s while an update runs) only while shown and the app is in front. */
@Composable
private fun MonitorDevices(
    state: UiState,
    monitor: MonitorState,
    progress: Map<String, UpdateProgress?>,
    modifier: Modifier,
    model: AppModel,
    onProcesses: (String) -> Unit,
    onTerminal: (PermissionRef) -> Unit,
    onFiles: (PermissionRef) -> Unit,
    onPermissions: (PermissionRef) -> Unit,
    onContainers: (PermissionRef) -> Unit,
    onServices: (PermissionRef) -> Unit,
    onNetwork: (PermissionRef) -> Unit,
    onHistory: (PermissionRef) -> Unit,
    onOperations: (PermissionRef) -> Unit,
    onRemediations: (String) -> Unit,
) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { model.runMonitor() }
    }
    val devices = state.devices.associateBy { it.id }
    val canUpdate = canUpdateRole(state.me?.role)
    val updatable = updatableDevices(state.devices)
    var confirm by remember { mutableStateOf<Device?>(null) }
    var powerAsk by remember { mutableStateOf<Pair<FleetItem, PowerAction>?>(null) }
    // "Günlüğü sıfırla" (P6b): the card whose corrupt journal the person wants to reset, until confirmed.
    var journalAsk by remember { mutableStateOf<FleetItem?>(null) }
    // "Eski kaydı kaldır": the old record the person wants to remove, until confirmed.
    var removeAsk by remember { mutableStateOf<FleetItem?>(null) }
    var confirmAll by remember { mutableStateOf(false) }
    var filter by remember { mutableStateOf(model.fleetFilter) }
    var query by rememberSaveable { mutableStateOf("") }
    val visible = visibleFleet(monitor.items, filter, query)

    PullToRefreshBox(isRefreshing = monitor.refreshing, onRefresh = { model.refreshMonitor() }, modifier = modifier.fillMaxSize()) {
        when {
            !monitor.loaded -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            monitor.items.isEmpty() -> Box(Modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) {
                Text(
                    monitor.error ?: stringResource(R.string.devices_empty),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            else -> LazyColumn(
                Modifier.fillMaxSize(),
                contentPadding = PaddingValues(start = MonitorGap, end = MonitorGap, top = 4.dp, bottom = MonitorGap),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                if (canUpdate && updatable.size >= 2) {
                    item(key = "update-all") {
                        Button(
                            onClick = { confirmAll = true },
                            enabled = updatable.any { it.id !in state.updating },
                            modifier = Modifier.fillMaxWidth(),
                        ) { Text(stringResource(R.string.update_all)) }
                    }
                }
                item(key = "filter") {
                    FleetFilterBar(filter, query, onFilter = { filter = it; model.fleetFilter = it }, onQuery = { query = it })
                }
                monitor.error?.let { error ->
                    item(key = "error") {
                        Text(error, color = Brand.Warning, style = MaterialTheme.typography.bodySmall)
                    }
                }
                if (visible.isEmpty()) {
                    item(key = "no-match") {
                        Text(
                            stringResource(R.string.fleet_no_match), color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                        )
                    }
                }
                items(visible, key = { it.id }) { item ->
                    MonitorCard(
                        item, devices[item.id], monitor.rates[item.id],
                        canUpdate = canUpdate, updating = item.id in state.updating,
                        progress = progress[item.id],
                        onUpdate = { confirm = it },
                        onProcesses = { onProcesses(item.id) },
                        // An "ssh" card: Dosyalar always (read-only share: browse and read only);
                        // Terminal for admins while the server is online and not shared read-only.
                        onTerminal = if (!item.isSsh || showsSshTerminal(item, state.me?.role)) {
                            { onTerminal(PermissionRef.of(item)) }
                        } else null,
                        onFiles = { onFiles(PermissionRef.of(item)) },
                        onPermissions = { onPermissions(PermissionRef.of(item)) },
                        onContainers = { onContainers(HostSubject.of(item).ref) },
                        onServices = { onServices(HostSubject.of(item).ref) },
                        onNetwork = { onNetwork(HostSubject.of(item).ref) },
                        onHistory = { onHistory(HostSubject.of(item).ref) },
                        onOperations = { onOperations(PermissionRef.of(item)) },
                        onRemediations = if (!item.isSsh) { { onRemediations(item.id) } } else null,
                        onPower = if (showsPower(item, state.me?.role)) { action -> powerAsk = item to action } else null,
                        onResetJournal = { journalAsk = item },
                        onRemoveOld = if (canUpdate) { { removeAsk = item } } else null,
                    )
                }
            }
        }
    }

    journalAsk?.let { item ->
        JournalResetDialog(item.name, onDismiss = { journalAsk = null }) { model.resetOperationJournal(item.id, item.name) }
    }

    removeAsk?.let { item ->
        RemoveOldRecordDialog(item.name, onDismiss = { removeAsk = null }) { model.removeOldRecord(item.id, item.name) }
    }

    powerAsk?.let { (item, action) ->
        PowerDialog(item, action, onDismiss = { powerAsk = null }) { typed, delay ->
            model.power(PermissionRef.of(item), action, typed, delay)
        }
    }

    confirm?.let { device ->
        AlertDialog(
            onDismissRequest = { confirm = null },
            title = { Text(stringResource(R.string.update_confirm_title, device.name)) },
            text = { Text(stringResource(R.string.update_confirm_body)) },
            confirmButton = {
                TextButton(onClick = { confirm = null; model.updateDevice(device) }) { Text(stringResource(R.string.update_button)) }
            },
            dismissButton = { TextButton(onClick = { confirm = null }) { Text(stringResource(R.string.cancel)) } },
        )
    }
    if (confirmAll) {
        AlertDialog(
            onDismissRequest = { confirmAll = false },
            title = { Text(stringResource(R.string.update_all_confirm_title, updatable.size)) },
            text = { Text(stringResource(R.string.update_all_confirm_body)) },
            confirmButton = {
                TextButton(onClick = { confirmAll = false; model.updateAll() }) { Text(stringResource(R.string.update_all)) }
            },
            dismissButton = { TextButton(onClick = { confirmAll = false }) { Text(stringResource(R.string.cancel)) } },
        )
    }
}

/** Tümü / Sorunlu / Çevrimiçi / Çevrimdışı and the search box (name, hostname or address). */
@Composable
private fun FleetFilterBar(filter: FleetFilter, query: String, onFilter: (FleetFilter) -> Unit, onQuery: (String) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            FleetFilter.entries.forEach { value ->
                FilterChip(
                    selected = filter == value, onClick = { onFilter(value) },
                    label = {
                        Text(
                            stringResource(
                                when (value) {
                                    FleetFilter.All -> R.string.fleet_filter_all
                                    FleetFilter.Problems -> R.string.fleet_filter_problems
                                    FleetFilter.Online -> R.string.fleet_filter_online
                                    FleetFilter.Offline -> R.string.fleet_filter_offline
                                },
                            ),
                        )
                    },
                )
            }
        }
        OutlinedTextField(
            value = query, onValueChange = onQuery, singleLine = true,
            placeholder = { Text(stringResource(R.string.fleet_search)) },
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@Composable
fun presenceTexts(): PresenceTexts {
    val res = LocalResources.current
    return PresenceTexts(
        booted = { res.getString(R.string.presence_booted_at, it) },
        cpu = { res.getString(R.string.presence_cpu, it) },
        memory = { res.getString(R.string.presence_memory, it) },
        disk = { res.getString(R.string.presence_disk, it) },
    )
}

/** "Açık, oturum açılmadı · Açılış: 43 dk önce · CPU %8 · …" (docs/DEVICE_PRESENCE.md). */
@Composable
fun bootedLine(presence: DevicePresence?): String =
    listOf(stringResource(R.string.device_booted), presenceSummary(presence, System.currentTimeMillis(), presenceTexts(), agoTexts()))
        .filter { it.isNotEmpty() }.joinToString(" · ")

@Composable
fun agoTexts() = AgoTexts(
    justNow = stringResource(R.string.ago_just_now),
    minutes = stringResource(R.string.ago_minutes),
    hours = stringResource(R.string.ago_hours),
    days = stringResource(R.string.ago_days),
)

@Composable
fun MonitorCard(
    item: FleetItem,
    device: Device?,
    rate: NetRate?,
    canUpdate: Boolean,
    updating: Boolean,
    progress: UpdateProgress?,
    onUpdate: (Device) -> Unit,
    onProcesses: (() -> Unit)? = null,
    onTerminal: (() -> Unit)? = null,
    onFiles: (() -> Unit)? = null,
    /** Yapay zekâ yetkileri (in the card's menu; an "ssh" item opens its SSH target). */
    onPermissions: (() -> Unit)? = null,
    /** Konteynerler (next to Süreçler, and in the card's menu): an agent device, or an "ssh" card's shared server. */
    onContainers: (() -> Unit)? = null,
    /** Servisler (next to Konteynerler, and in the card's menu): an agent device, or an "ssh" card's shared server. */
    onServices: (() -> Unit)? = null,
    /** Ağ ve güvenlik (in the card's menu, next to Servisler): an agent device, or an "ssh" card's shared server. */
    onNetwork: (() -> Unit)? = null,
    /** Geçmiş (in the card's menu): the server's metric history, also while the machine is offline. */
    onHistory: (() -> Unit)? = null,
    /** İşlemler (in the card's menu): this machine's approved operations and their delivery state. */
    onOperations: (() -> Unit)? = null,
    /** Öneriler (in the card's menu): the AI's remediation proposals for this agent device; null for an SSH server. */
    onRemediations: (() -> Unit)? = null,
    /** Yeniden başlat / Kapat (in the card's menu): admins only, never for an SSH server shared read-only. */
    onPower: ((PowerAction) -> Unit)? = null,
    /** "Günlüğü sıfırla" under the red "İşlem günlüğü bozuk" line (P6b); null: the line without the button. */
    onResetJournal: (() -> Unit)? = null,
    /** "Eski kaydı kaldır" on an old record of a re-enrolled machine (admins); null: the note without the button. */
    onRemoveOld: (() -> Unit)? = null,
) {
    var menu by remember { mutableStateOf(false) }
    Card(
        Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.large,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(MonitorGap), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                val dot = when (item.status) {
                    FleetStatus.Online -> Brand.Success
                    FleetStatus.Unresponsive -> Brand.Warning
                    // On, no one signed in: amber, not the grey of offline.
                    FleetStatus.Offline -> if (item.isBooted) Brand.Warning else MaterialTheme.colorScheme.outline
                }
                Box(Modifier.size(10.dp).background(dot, CircleShape))
                Spacer(Modifier.width(10.dp))
                Text(
                    item.name, style = MaterialTheme.typography.titleMedium,
                    modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
                if (item.isSsh) {
                    Text(
                        stringResource(R.string.monitor_ssh_badge), style = MaterialTheme.typography.labelSmall, color = Brand.Accent,
                        modifier = Modifier
                            .padding(end = 8.dp)
                            .background(Brand.Accent.copy(alpha = 0.14f), RoundedCornerShape(4.dp))
                            .padding(horizontal = 6.dp, vertical = 1.dp),
                    )
                }
                platformName(item.platform)?.let {
                    Text(it, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                if (onPermissions != null) {
                    Box {
                        IconButton(onClick = { menu = true }, modifier = Modifier.size(32.dp)) {
                            Icon(Icons.Outlined.MoreVert, stringResource(R.string.more_actions))
                        }
                        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                            DropdownMenuItem(
                                text = { Text(stringResource(R.string.permissions)) },
                                onClick = { menu = false; onPermissions() },
                            )
                            if (onContainers != null && showsHostButtons(item)) {
                                DropdownMenuItem(
                                    text = { Text(stringResource(R.string.containers_button)) },
                                    onClick = { menu = false; onContainers() },
                                )
                            }
                            if (onServices != null && showsHostButtons(item)) {
                                DropdownMenuItem(
                                    text = { Text(stringResource(R.string.services_button)) },
                                    onClick = { menu = false; onServices() },
                                )
                            }
                            if (onNetwork != null && showsHostButtons(item)) {
                                DropdownMenuItem(
                                    text = { Text(stringResource(R.string.network_button)) },
                                    onClick = { menu = false; onNetwork() },
                                )
                            }
                            if (onHistory != null) {
                                DropdownMenuItem(
                                    text = { Text(stringResource(R.string.history_button)) },
                                    onClick = { menu = false; onHistory() },
                                )
                            }
                            if (onOperations != null) {
                                DropdownMenuItem(
                                    text = { Text(stringResource(R.string.operations_button)) },
                                    onClick = { menu = false; onOperations() },
                                )
                            }
                            if (onRemediations != null) {
                                DropdownMenuItem(
                                    text = { Text(stringResource(R.string.remediations_title)) },
                                    onClick = { menu = false; onRemediations() },
                                )
                            }
                            if (onPower != null) {
                                HorizontalDivider()
                                DropdownMenuItem(
                                    text = { Text(stringResource(R.string.power_restart_menu)) },
                                    onClick = { menu = false; onPower(PowerAction.Restart) },
                                )
                                DropdownMenuItem(
                                    text = { Text(stringResource(R.string.power_shutdown_menu)) },
                                    onClick = { menu = false; onPower(PowerAction.Shutdown) },
                                )
                            }
                        }
                    }
                }
            }
            if (item.isSsh) {
                item.via?.let {
                    Text(
                        stringResource(R.string.monitor_ssh_via, it), style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                }
            } else {
                // No agent on an SSH server: no version, no update. An old record or a device offline
                // for more than 10 minutes never shows a "waiting for the update" bar.
                val shown = cardUpdate(
                    item.supersededBy ?: device?.supersededBy,
                    item.updateOffline || device?.updateOffline == true,
                    progress, item.online, item.lastSeenAt ?: device?.lastSeenAt, System.currentTimeMillis(),
                )
                when (shown) {
                    CardUpdate.Superseded -> SupersededNotice(device?.agentVersion ?: item.agentVersion, onRemoveOld)
                    CardUpdate.OfflineWaiting -> UpdateControls(
                        device, device?.agentVersion ?: item.agentVersion, canUpdate, updating, null, onUpdate, offlineWaiting = true,
                    )
                    is CardUpdate.Normal -> UpdateControls(
                        device, device?.agentVersion ?: item.agentVersion, canUpdate, updating, shown.progress, onUpdate,
                    )
                }
            }
            // P6b: a corrupt operation journal blocks new high-risk actions until a person resets it.
            if (!item.isSsh && OperationJournal.isCorrupt(item.operationJournal ?: device?.operationJournal)) {
                JournalWarning(onResetJournal)
            }
            // "Yeniden başlatılıyor…", "Geri geldi (açılış 12:03)", "15 dk içinde dönmedi" (red), "Kapatıldı".
            powerLine(item.powerOperation)?.let { line ->
                Text(
                    if (line.arg != null) stringResource(line.text, line.arg) else stringResource(line.text),
                    color = when {
                        line.critical -> Brand.Danger
                        line.back -> Brand.Success
                        else -> Brand.Warning
                    },
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = if (line.critical) FontWeight.SemiBold else FontWeight.Normal,
                )
            }
            val health = item.health
            when {
                item.status == FleetStatus.Offline && item.isSsh -> Text(
                    stringResource(R.string.monitor_ssh_computer_offline), color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                item.status == FleetStatus.Offline && item.isBooted -> Text(
                    bootedLine(item.presence), color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                item.status == FleetStatus.Offline -> {
                    val ago = formatAgo(item.lastSeenAt?.let(::parseTime), System.currentTimeMillis(), agoTexts())
                    Text(
                        if (ago == null) stringResource(R.string.monitor_offline) else stringResource(R.string.monitor_last_seen, ago),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                item.status == FleetStatus.Unresponsive -> {
                    val reason = if (item.error == "timeout") stringResource(R.string.monitor_timeout) else shortError(item.error)
                    Text(
                        listOfNotNull(stringResource(R.string.monitor_unresponsive), reason).joinToString(" · "),
                        color = Brand.Warning, style = MaterialTheme.typography.bodyMedium,
                    )
                    CardFacts(item, null)
                }
                item.error != null -> Text(
                    if (item.error == "timeout") stringResource(R.string.monitor_timeout) else item.error,
                    color = Brand.Warning, style = MaterialTheme.typography.bodyMedium,
                )
                health == null -> {
                    Text(stringResource(R.string.monitor_no_data), color = MaterialTheme.colorScheme.onSurfaceVariant)
                    CardFacts(item, null)
                }
                else -> {
                    HealthDetails(health, if (item.isSsh) null else rate, showNetwork = !item.isSsh)
                    CardFacts(item, health)
                }
            }
            // Süreçler: only for a connected agent (the server answers 409 for an offline one; never for SSH).
            // Terminal and Dosyalar: the same gating, inside the app (never the web panel).
            // A shared SSH server: Konteynerler and Servisler while its computer is online, Terminal when
            // given (see showsSshTerminal) and Dosyalar (no Süreçler).
            val sshButtons = if (!item.isSsh) emptyList() else listOfNotNull(
                onContainers?.takeIf { showsHostButtons(item) }?.let { R.string.containers_button to it },
                onServices?.takeIf { showsHostButtons(item) }?.let { R.string.services_button to it },
                onTerminal?.let { R.string.terminal_button to it },
                onFiles?.let { R.string.files_button to it },
            )
            if (sshButtons.isNotEmpty()) {
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    sshButtons.forEach { (label, action) ->
                        OutlinedButton(
                            onClick = action,
                            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 4.dp),
                            modifier = Modifier.height(34.dp),
                        ) { Text(stringResource(label)) }
                    }
                }
            }
            if (showsProcessesButton(item) && (onProcesses != null || onContainers != null || onServices != null || onTerminal != null || onFiles != null)) {
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    listOfNotNull(
                        onProcesses?.let { R.string.processes_button to it },
                        onContainers?.let { R.string.containers_button to it },
                        onServices?.let { R.string.services_button to it },
                        onTerminal?.let { R.string.terminal_button to it },
                        onFiles?.let { R.string.files_button to it },
                    ).forEach { (label, action) ->
                        OutlinedButton(
                            onClick = action,
                            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 4.dp),
                            modifier = Modifier.height(34.dp),
                        ) { Text(stringResource(label)) }
                    }
                }
            }
        }
    }
}

@Composable
private fun HealthDetails(health: FleetHealth, rate: NetRate?, showNetwork: Boolean = true) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        // "72 °C" next to the CPU use when the device sends it (orange from 90 °C).
        MetricBar(
            stringResource(R.string.monitor_cpu), health.cpuPercent, formatTemperature(health.cpuTemperatureC),
            detailColor = if (cpuTempLevel(health.cpuTemperatureC) == Level.Warning) Brand.Warning else null,
        )
        MetricBar(
            stringResource(R.string.monitor_memory), health.memoryPercent,
            health.memoryTotalBytes?.let { formatBytes(it) },
        )
        val free = health.diskAvailableBytes?.let { formatBytes(it) }
        MetricBar(
            stringResource(R.string.monitor_disk), health.diskPercent,
            when {
                health.diskMount != null && free != null -> stringResource(R.string.monitor_disk_free, health.diskMount, free)
                else -> health.diskMount
            },
        )
        GpuLines(health)
        if (showNetwork) {
            val down = formatRate(rate?.rxPerSecond)
            val up = formatRate(rate?.txPerSecond)
            InfoRow(
                stringResource(R.string.monitor_network),
                if (down == null && up == null) "" else "↓ ${down ?: "–"}   ↑ ${up ?: "–"}",
            )
        }
        if (health.load5 == null || health.load15 == null) {
            health.load1?.let { InfoRow(stringResource(R.string.monitor_load), formatLoad(it)) }
        }
        health.uptimeSeconds?.let { seconds ->
            val units = UptimeUnits(
                stringResource(R.string.uptime_day), stringResource(R.string.uptime_hour), stringResource(R.string.uptime_minute),
            )
            InfoRow(stringResource(R.string.monitor_uptime), formatUptime(seconds, units))
        }
        health.osVersion?.let { InfoRow(stringResource(R.string.monitor_os), it) }
    }
}

/**
 * The compact secondary facts of a card, each only when known: swap (only with swap), load 1/5/15
 * (not on Windows), the first address (tap to copy), latency and network errors (only when > 0).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CardFacts(item: FleetItem, health: FleetHealth?) {
    val context = LocalContext.current
    val copied = stringResource(R.string.copied)
    val swap = health?.let(::swapPercentShown)
    val load = health?.let { formatLoadTriple(it, item.platform) }
    val errors = health?.let(::networkErrorsShown)
    val facts = listOfNotNull(
        if (swap != null) stringResource(R.string.monitor_swap, formatPercent(swap)) else null,
        if (load != null) stringResource(R.string.monitor_load_triple, load) else null,
        if (item.rttMs != null) stringResource(R.string.monitor_latency, item.rttMs) else null,
        if (errors != null) stringResource(R.string.monitor_network_errors, errors) else null,
    )
    val address = health?.addresses?.firstOrNull()
    if (facts.isEmpty() && address == null) return
    val style = MaterialTheme.typography.bodySmall
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        address?.let { ip ->
            val label = stringResource(R.string.monitor_copy_address, ip)
            Text(
                ip, style = style, color = Brand.Accent, fontFamily = FontFamily.Monospace,
                modifier = Modifier.clickable(onClickLabel = label, role = Role.Button) {
                    context.getSystemService(ClipboardManager::class.java)
                        ?.setPrimaryClip(ClipData.newPlainText("WECOMMANDER", ip))
                    Toast.makeText(context, copied, Toast.LENGTH_SHORT).show()
                },
            )
        }
        facts.forEach { Text(it, style = style, color = muted) }
    }
}

/** One line per GPU (at most two, then "+N"): name · use · VRAM · temperature (orange from 85 °C, red from 95 °C). */
@Composable
private fun GpuLines(health: FleetHealth) {
    val (gpus, more) = shownGpus(health)
    if (gpus.isEmpty()) return
    val label = stringResource(R.string.monitor_gpu)
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val moreText = moreGpusText(more)
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        gpus.forEachIndexed { i, gpu ->
            val temperature = formatTemperature(gpu.temperatureC)
            val level = gpuTempLevel(gpu.temperatureC)
            val text = buildAnnotatedString {
                withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { append(label) }
                append("  ")
                withStyle(SpanStyle(color = muted)) { append(gpuSummary(gpu)) }
                if (temperature != null) {
                    withStyle(SpanStyle(color = muted)) { append(" · ") }
                    withStyle(SpanStyle(color = if (level == Level.Normal) muted else levelColor(level))) { append(temperature) }
                }
                if (i == gpus.lastIndex && moreText != null) withStyle(SpanStyle(color = muted)) { append("  $moreText") }
            }
            Text(text, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
private fun MetricBar(label: String, percent: Double?, detail: String?, detailColor: Color? = null) {
    val color = levelColor(percentLevel(percent))
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(label, style = MaterialTheme.typography.labelLarge, modifier = Modifier.weight(1f))
            detail?.let {
                Text(
                    it, style = MaterialTheme.typography.labelSmall, color = detailColor ?: MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(end = 8.dp),
                )
            }
            Text(
                percent?.let(::formatPercent) ?: "–",
                style = MaterialTheme.typography.labelLarge,
                color = if (percent == null) MaterialTheme.colorScheme.onSurfaceVariant else if (color == Brand.Accent) Brand.Text else color,
            )
        }
        Box(
            Modifier.fillMaxWidth().height(6.dp)
                .background(Brand.Stroke, RoundedCornerShape(3.dp)),
        ) {
            Box(
                Modifier.fillMaxWidth(barFraction(percent)).height(6.dp)
                    .background(color, RoundedCornerShape(3.dp)),
            )
        }
    }
}

@Composable
private fun InfoRow(label: String, value: String) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(label, style = MaterialTheme.typography.labelLarge, modifier = Modifier.weight(1f))
        Text(value, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

/**
 * Agent version and one update control: "Güncelleme var" (starts the update after the
 * confirmation), "Tekrar dene" after a failure, a muted "Güncel", or nothing while an update runs
 * or the server does not know; then the progress bar (only while running) and the status line.
 */
@Composable
fun UpdateControls(
    device: Device?,
    agentVersion: String?,
    canUpdate: Boolean,
    updating: Boolean,
    progress: UpdateProgress?,
    onUpdate: (Device) -> Unit,
    /** "Çevrimdışı — güncelleme bağlanınca yapılacak" instead of the button, the bar and "bekleniyor". */
    offlineWaiting: Boolean = false,
) {
    val pending = !offlineWaiting && progress == null && device?.updateRequestedAt != null
    val button = if (offlineWaiting) UpdateButton.Hidden else updateButton(device, progress)
    if (agentVersion == null && button == UpdateButton.Hidden && !pending && progress == null && !offlineWaiting) return
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            agentVersion?.let {
                Text(
                    stringResource(R.string.agent_version, it), style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Spacer(Modifier.weight(1f))
            when {
                pending -> Text(
                    stringResource(R.string.update_pending), style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                device != null && (button == UpdateButton.Available || button == UpdateButton.Retry) -> OutlinedButton(
                    onClick = { onUpdate(device) }, enabled = canUpdate && !updating,
                    contentPadding = PaddingValues(horizontal = 14.dp, vertical = 4.dp),
                    border = BorderStroke(1.dp, if (canUpdate) Brand.Warning else MaterialTheme.colorScheme.outlineVariant),
                    modifier = Modifier.height(34.dp),
                ) {
                    if (updating) {
                        CircularProgressIndicator(Modifier.size(14.dp), strokeWidth = 2.dp)
                    } else {
                        Text(
                            stringResource(if (button == UpdateButton.Retry) R.string.update_retry else R.string.update_available),
                            color = if (canUpdate) Brand.Warning else MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                button == UpdateButton.UpToDate -> Text(
                    stringResource(if (device?.appStore == true) R.string.update_up_to_date_store else R.string.update_up_to_date), style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        if (offlineWaiting) {
            Text(
                stringResource(R.string.update_offline_waiting), style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        progress?.let { UpdateProgressView(it) }
    }
}

/** An old record of a machine that enrolled again: the note and, for admins, "Eski kaydı kaldır". */
@Composable
fun SupersededNotice(agentVersion: String?, onRemove: (() -> Unit)?) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        agentVersion?.let {
            Text(
                stringResource(R.string.agent_version, it), style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Text(stringResource(R.string.superseded_notice), style = MaterialTheme.typography.bodyMedium, color = Brand.Warning)
        if (onRemove != null) {
            OutlinedButton(
                onClick = onRemove,
                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 4.dp),
                modifier = Modifier.height(34.dp),
            ) { Text(stringResource(R.string.superseded_remove)) }
        }
    }
}

/** The confirmation before "Eski kaydı kaldır". */
@Composable
fun RemoveOldRecordDialog(name: String, onDismiss: () -> Unit, onConfirm: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.superseded_remove_title, name)) },
        text = { Text(stringResource(R.string.superseded_remove_body)) },
        confirmButton = {
            TextButton(onClick = { onDismiss(); onConfirm() }) { Text(stringResource(R.string.superseded_remove), color = Brand.Danger) }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.cancel)) } },
    )
}

@Composable
fun progressTexts() = ProgressTexts(
    waitingApp = stringResource(R.string.progress_waiting_app),
    starting = stringResource(R.string.progress_starting),
    downloading = stringResource(R.string.progress_downloading),
    installing = stringResource(R.string.progress_installing),
    restarting = stringResource(R.string.progress_restarting),
    done = stringResource(R.string.progress_done),
    doneShort = stringResource(R.string.progress_done_short),
    appNotResponding = stringResource(R.string.progress_app_not_responding),
    timeout = stringResource(R.string.progress_timeout),
    failed = stringResource(R.string.progress_failed),
)

/**
 * While running: the bar (indeterminate while the percent is unknown) and "Kuruluyor… %40 · 1 dk 20 sn".
 * Done: only the green "Güncellendi: a → b"; failed: only the red reason.
 */
@Composable
fun UpdateProgressView(progress: UpdateProgress) {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    if (progress.running) {
        LaunchedEffect(progress) {
            while (true) {
                now = System.currentTimeMillis()
                delay(1_000)
            }
        }
    }
    val color = when {
        progress.done -> Brand.Success
        progress.failed -> Brand.Danger
        else -> Brand.Accent
    }
    val units = ElapsedUnits(
        stringResource(R.string.elapsed_hour), stringResource(R.string.elapsed_minute), stringResource(R.string.elapsed_second),
    )
    val status = updateStatusText(progress, progressTexts())
    val elapsed = if (progress.running) updateElapsedMillis(progress, now)?.let { formatElapsed(it, units) } else null
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        val fraction = progressFraction(progress)
        if (!progress.running) {
            // Done or failed: only the green / red line below.
        } else if (fraction == null) {
            LinearProgressIndicator(Modifier.fillMaxWidth().height(4.dp), color = color, trackColor = Brand.Stroke)
        } else {
            LinearProgressIndicator(
                progress = { fraction }, modifier = Modifier.fillMaxWidth().height(4.dp),
                color = color, trackColor = Brand.Stroke,
            )
        }
        Text(
            if (elapsed == null) status else "$status · $elapsed",
            style = MaterialTheme.typography.bodySmall,
            color = if (progress.failed) Brand.Danger else if (progress.done) Brand.Success else MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** A Linux agent without root: the one sudo command to run there, with a copy button. */
@Composable
fun NeedsRootDialog(names: List<String>, onDismiss: () -> Unit) {
    val context = LocalContext.current
    val copied = stringResource(R.string.copied)
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.update_needs_root_title)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(stringResource(R.string.update_needs_root, names.joinToString(", ")))
                Surface(color = MaterialTheme.colorScheme.background, shape = MaterialTheme.shapes.small, modifier = Modifier.fillMaxWidth()) {
                    Text(
                        ROOT_INSTALL_COMMAND, fontFamily = FontFamily.Monospace, color = MaterialTheme.colorScheme.onPrimaryContainer,
                        style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(12.dp),
                    )
                }
            }
        },
        confirmButton = {
            TextButton(onClick = {
                context.getSystemService(ClipboardManager::class.java)
                    ?.setPrimaryClip(ClipData.newPlainText("WECOMMANDER", ROOT_INSTALL_COMMAND))
                Toast.makeText(context, copied, Toast.LENGTH_SHORT).show()
            }) { Text(stringResource(R.string.copy)) }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.close)) } },
    )
}

/**
 * Yeniden başlat / Kapat: the person types the exact name (the button stays
 * off until it matches) and may set a delay; the tap is the approval.
 */
@Composable
private fun PowerDialog(
    item: FleetItem,
    action: PowerAction,
    onDismiss: () -> Unit,
    send: suspend (String, Int) -> String?,
) {
    var typed by remember { mutableStateOf("") }
    var delay by remember { mutableStateOf(POWER_DEFAULT_DELAY.toString()) }
    var sending by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()
    val seconds = parsePowerDelay(delay)
    val shutdown = action == PowerAction.Shutdown
    AlertDialog(
        onDismissRequest = { if (!sending) onDismiss() },
        title = {
            Text(stringResource(if (shutdown) R.string.power_shutdown_title else R.string.power_restart_title, item.name))
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(stringResource(R.string.power_warning))
                if (shutdown) Text(stringResource(R.string.power_shutdown_warning))
                Text(stringResource(R.string.power_prompt, item.name), fontWeight = FontWeight.SemiBold)
                OutlinedTextField(
                    value = typed, onValueChange = { typed = it }, singleLine = true,
                    placeholder = { Text(item.name) },
                    keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, capitalization = KeyboardCapitalization.None),
                )
                OutlinedTextField(
                    value = delay, onValueChange = { delay = it.take(3) }, singleLine = true,
                    label = { Text(stringResource(R.string.power_delay)) },
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    isError = seconds == null,
                )
                error?.let { Text(it, color = Brand.Danger, style = MaterialTheme.typography.bodySmall) }
            }
        },
        confirmButton = {
            TextButton(
                enabled = !sending && seconds != null && powerConfirmMatches(typed, item.name),
                onClick = {
                    val chosen = seconds ?: return@TextButton
                    sending = true
                    scope.launch {
                        val failed = send(typed, chosen)
                        sending = false
                        if (failed == null) onDismiss() else error = failed
                    }
                },
            ) {
                Text(
                    stringResource(if (shutdown) R.string.power_shutdown_button else R.string.power_restart_button),
                    color = Brand.Danger,
                )
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !sending) { Text(stringResource(R.string.cancel)) }
        },
    )
}
