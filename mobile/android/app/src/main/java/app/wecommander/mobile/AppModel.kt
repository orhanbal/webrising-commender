package app.wecommander.mobile

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

enum class Phase { SignedOut, Linking, SignedIn }

data class UiState(
    val phase: Phase = Phase.SignedOut,
    val server: String = Api.DEFAULT_SERVER,
    val approveUrl: String? = null,
    val me: Me? = null,
    val pending: List<Approval> = emptyList(),
    val devices: List<Device> = emptyList(),
    val autonomy: List<AutonomyItem> = emptyList(),
    val loaded: Boolean = false,
    val busy: Boolean = false,
    val error: String? = null,
    val message: String? = null,
    /** Approvals being sent, so their buttons stay disabled. */
    val deciding: Set<String> = emptySet(),
    /** Devices whose update request is being sent. */
    val updating: Set<String> = emptySet(),
    /** Linux devices that need sudo once before they can update (shown with the command to copy). */
    val needsRoot: List<String> = emptyList(),
)

/** The İzleme screen: the last /api/fleet/health reply and the network rates computed from it. */
data class MonitorState(
    val items: List<FleetItem> = emptyList(),
    val rates: Map<String, NetRate> = emptyMap(),
    val loaded: Boolean = false,
    val refreshing: Boolean = false,
    val error: String? = null,
)

/** Süreçler: the last process list of one device; [error] replaces the list (never a false empty list). */
data class ProcessesState(
    val deviceId: String? = null,
    val items: List<ProcessInfo> = emptyList(),
    val loaded: Boolean = false,
    val refreshing: Boolean = false,
    val error: String? = null,
    /** PIDs being ended, so their button stays disabled. */
    val killing: Set<Long> = emptySet(),
    val observedAt: String? = null,
)

/**
 * Konteynerler: the last container list of one device or shared SSH server ([ref]); [error] replaces
 * the list (never a false empty list). [readonly]: an SSH server shared read-only (no action buttons).
 */
data class ContainersState(
    val ref: PermissionRef? = null,
    val readonly: Boolean = false,
    val list: ContainerList? = null,
    val loaded: Boolean = false,
    val refreshing: Boolean = false,
    val error: String? = null,
    /** Container ids with an action being sent, so their buttons stay disabled. */
    val busy: Set<String> = emptySet(),
)

/** Loglar of one container, shown over Konteynerler while [container] is set. */
data class ContainerLogsState(
    val ref: PermissionRef? = null,
    val container: ContainerInfo? = null,
    val tail: Int = DEFAULT_LOG_TAIL,
    val logs: ContainerLogs? = null,
    val loading: Boolean = false,
    val error: String? = null,
)

/**
 * Servisler: the last service list of one device or shared SSH server ([ref]); [error] replaces the
 * list (never a false empty list). [readonly]: an SSH server shared read-only (no action buttons).
 */
data class ServicesState(
    val ref: PermissionRef? = null,
    val readonly: Boolean = false,
    val list: ServiceList? = null,
    val loaded: Boolean = false,
    val refreshing: Boolean = false,
    val error: String? = null,
    /** Units with an action being sent, so their buttons stay disabled. */
    val busy: Set<String> = emptySet(),
)

/** Loglar of one service, shown over Servisler while [unit] is set. */
data class ServiceLogsState(
    val ref: PermissionRef? = null,
    val unit: ServiceUnit? = null,
    val sinceMinutes: Int = DEFAULT_SERVICE_LOG_MINUTES,
    val level: ServiceLogLevel = ServiceLogLevel.All,
    val logs: ServiceLogs? = null,
    val loading: Boolean = false,
    val error: String? = null,
)

/** Zamanlanmış görevler: the task list and the actions in flight. */
data class ScheduledState(
    val tasks: List<ScheduledTask> = emptyList(),
    val loaded: Boolean = false,
    val refreshing: Boolean = false,
    val error: String? = null,
    /** Tasks with a toggle, run or delete being sent. */
    val busy: Set<String> = emptySet(),
    val saving: Boolean = false,
)

/** Canlı Akış: the lines kept in memory (the last 1000) and why the poll stopped, if it did. */
data class LiveState(
    val lines: List<LiveLine> = emptyList(),
    /** Not admin or owner (403). */
    val forbidden: Boolean = false,
    /** The last network error; the poll retries after 3 s. */
    val error: String? = null,
    val connected: Boolean = false,
)

class AppModel(application: Application) : AndroidViewModel(application) {
    private val app = application
    private val store = Store(application)
    private val _state = MutableStateFlow(
        UiState(
            phase = when {
                store.token != null -> Phase.SignedIn
                store.link != null -> Phase.Linking
                else -> Phase.SignedOut
            },
            server = store.server,
        ),
    )
    val state: StateFlow<UiState> = _state.asStateFlow()
    private val _monitor = MutableStateFlow(MonitorState())
    val monitor: StateFlow<MonitorState> = _monitor.asStateFlow()
    private val rateTracker = RateTracker()
    private val _live = MutableStateFlow(LiveState())
    val live: StateFlow<LiveState> = _live.asStateFlow()
    private val liveCursor = LiveCursor()
    private val _processes = MutableStateFlow(ProcessesState())
    val processes: StateFlow<ProcessesState> = _processes.asStateFlow()
    private val _containers = MutableStateFlow(ContainersState())
    val containers: StateFlow<ContainersState> = _containers.asStateFlow()
    private val _containerLogs = MutableStateFlow(ContainerLogsState())
    val containerLogs: StateFlow<ContainerLogsState> = _containerLogs.asStateFlow()
    private val _services = MutableStateFlow(ServicesState())
    val services: StateFlow<ServicesState> = _services.asStateFlow()
    private val _serviceLogs = MutableStateFlow(ServiceLogsState())
    val serviceLogs: StateFlow<ServiceLogsState> = _serviceLogs.asStateFlow()
    private val _scheduled = MutableStateFlow(ScheduledState())
    val scheduled: StateFlow<ScheduledState> = _scheduled.asStateFlow()

    /** Dosyalar and Terminal of an agent device. */
    val workspace = DeviceWorkspace(
        app, viewModelScope, api = { store.api() },
        unauthorized = { fail(it) },
        showMessage = { text -> _state.update { it.copy(message = text) } },
        showError = { text -> _state.update { it.copy(error = text) } },
    )

    /** Yapay zekâ yetkileri of a device or a shared SSH server. */
    val permissions = AiPermissionsModel(
        app, viewModelScope, api = { store.api() },
        unauthorized = { fail(it) },
        changed = { refresh() },
    )

    /** Alarmlar: the server's alerts and their settings. */
    val alerts = AlertsModel(app, viewModelScope, api = { store.api() }, unauthorized = { fail(it) })

    /** Uç noktalar: the endpoint checks (opened from Alarmlar). */
    val endpoints = EndpointsModel(app, viewModelScope, api = { store.api() }, unauthorized = { fail(it) })

    /** Ağ ve güvenlik: a device's or shared SSH server's ports, firewall and security checks (read-only). */
    val network = NetworkModel(app, viewModelScope, api = { store.api() }, unauthorized = { fail(it) })
    val history = HistoryModel(app, viewModelScope, api = { store.api() }, unauthorized = { fail(it) })

    /** İşlemler (V2 B03): approved operations and their delivery state; the count on Onaylar. */
    val operations = OperationsModel(app, viewModelScope, api = { store.api() }, unauthorized = { fail(it) })

    /** Öneriler (P6b): AI remediation proposals; approve / reject / cancel; the count on Onaylar. */
    val remediations = RemediationsModel(app, viewModelScope, api = { store.api() }, unauthorized = { fail(it) })

    /** A long poll cannot be interrupted; a reply that arrives after the loop restarted is dropped. */
    @Volatile
    private var liveGeneration = 0
    private var linkJob: Job? = null
    private var lastFull = 0L

    init {
        if (_state.value.phase == Phase.SignedIn) Push.register(app)
    }

    private suspend fun <T> io(block: () -> T): T = withContext(Dispatchers.IO) { block() }

    private fun fail(error: Throwable) {
        if (error is Api.Error.Unauthorized && _state.value.phase == Phase.SignedIn) {
            signedOut(app.getString(R.string.error_unauthorized))
            return
        }
        _state.update { it.copy(error = errorText(app, error)) }
    }

    fun clearMessages() = _state.update { it.copy(error = null, message = null) }

    // ---- while the app is open: approvals every few seconds, the rest every 30 s ----

    suspend fun runWhileOpen() {
        while (true) {
            when (_state.value.phase) {
                Phase.SignedIn -> sync()
                Phase.Linking -> pollLink()
                Phase.SignedOut -> {}
            }
            val wait = if (_state.value.phase == Phase.Linking) 2_000L else 5_000L
            withTimeoutOrNull(wait) { Events.refresh.first() }
        }
    }

    fun refresh() = viewModelScope.launch { sync(full = true) }

    private suspend fun sync(full: Boolean = false) {
        val api = store.api() ?: return
        try {
            val pending = io { api.pending() }
            val now = System.currentTimeMillis()
            val everything = full || now - lastFull > 30_000 || !_state.value.loaded
            if (everything) {
                val me = io { api.me() }
                val devices = io { api.devices() }
                val autonomy = io { api.autonomy() }
                lastFull = now
                _state.update { it.copy(me = me, devices = devices, autonomy = autonomy) }
            }
            // Only the error a failed sync left is cleared here: an action's error (an update
            // request, a decision) must stay until the snackbar has shown it.
            _state.update {
                it.copy(pending = pending, loaded = true, error = if (it.error != null && it.error == syncError) null else it.error)
            }
            syncError = null
            // A request decided elsewhere leaves this phone's notifications too.
            pending.map { it.id }.toSet().let { open ->
                previousPending.filter { it !in open }.forEach { Notifications.cancelApproval(app, it) }
                previousPending = open
            }
        } catch (e: Exception) {
            fail(e)
            syncError = _state.value.error
        }
    }

    /** The error text the last failed sync showed (cleared by the next successful one). */
    @Volatile
    private var syncError: String? = null

    private var previousPending: Set<String> = emptySet()

    // ---- sign-in in the browser ----

    fun signIn(server: String) {
        val address = server.trim().ifEmpty { Api.DEFAULT_SERVER }.let { if (it.startsWith("https://")) it else "https://$it" }
        _state.update { it.copy(busy = true, error = null) }
        viewModelScope.launch {
            try {
                val name = android.os.Build.MODEL.ifBlank { "Android" }.take(80)
                val link = io { Api(address).linkStart(name) }
                store.server = address
                store.link = link.requestId to link.requestSecret
                _state.update { it.copy(phase = Phase.Linking, server = store.server, approveUrl = link.approveUrl, busy = false) }
            } catch (e: Exception) {
                _state.update { it.copy(busy = false) }
                fail(e)
            }
        }
    }

    private suspend fun pollLink() {
        val (id, secret) = store.link ?: return
        try {
            val (status, token) = io { Api(store.server).linkPoll(id, secret) }
            when {
                status == "approved" && token != null -> {
                    store.link = null
                    store.token = token
                    _state.update { it.copy(phase = Phase.SignedIn, approveUrl = null, message = app.getString(R.string.signed_in)) }
                    Push.register(app)
                    sync(full = true)
                }
                status == "expired" || status == "consumed" -> {
                    store.link = null
                    _state.update { it.copy(phase = Phase.SignedOut, approveUrl = null, error = app.getString(R.string.error_link_expired)) }
                }
            }
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun cancelSignIn() {
        store.link = null
        _state.update { it.copy(phase = Phase.SignedOut, approveUrl = null) }
    }

    fun signOut() = viewModelScope.launch {
        val api = store.api()
        runCatching { io { api?.disconnect() } }
        signedOut(null)
    }

    private fun signedOut(message: String?) {
        _monitor.value = MonitorState()
        _processes.value = ProcessesState()
        _containers.value = ContainersState()
        _containerLogs.value = ContainerLogsState()
        _services.value = ServicesState()
        _serviceLogs.value = ServiceLogsState()
        _scheduled.value = ScheduledState()
        workspace.reset()
        permissions.reset()
        alerts.reset()
        endpoints.reset()
        network.reset()
        history.reset()
        operations.reset()
        remediations.reset()
        liveGeneration++
        synchronized(liveCursor) { liveCursor.reset() }
        _live.value = LiveState()
        Push.forget(app)
        store.token = null
        store.link = null
        _state.value = UiState(server = store.server, error = message)
    }

    // ---- approvals ----

    fun decide(approval: Approval, approve: Boolean) {
        val api = store.api() ?: return
        _state.update { it.copy(deciding = it.deciding + approval.id) }
        viewModelScope.launch {
            try {
                io { api.decide(approval.id, approve) }
                Notifications.cancelApproval(app, approval.id)
                _state.update {
                    it.copy(
                        pending = it.pending.filter { p -> p.id != approval.id },
                        message = app.getString(if (approve) R.string.approved else R.string.denied),
                    )
                }
            } catch (e: Exception) {
                fail(e)
            } finally {
                _state.update { it.copy(deciding = it.deciding - approval.id) }
                sync()
            }
        }
    }

    // ---- autonomous mode ----

    fun startAutonomy(minutes: Int?, deviceIds: List<String>?, password: String, done: (Boolean) -> Unit) {
        val api = store.api() ?: return
        _state.update { it.copy(busy = true, error = null) }
        viewModelScope.launch {
            val ok = try {
                io { api.setAutonomy(true, minutes, deviceIds, password) }
                _state.update { it.copy(message = app.getString(R.string.autonomy_started)) }
                true
            } catch (e: Exception) {
                fail(e)
                false
            }
            _state.update { it.copy(busy = false) }
            sync(full = true)
            done(ok)
        }
    }

    /** Settings → "Send a test notification": re-saves this phone's token, then asks the server to push. */
    fun testPush() {
        if (!Notifications.allowed(app)) {
            _state.update { it.copy(error = app.getString(R.string.test_push_blocked)) }
            return
        }
        val api = store.api() ?: return
        _state.update { it.copy(busy = true, error = null) }
        viewModelScope.launch {
            try {
                val result = io {
                    if (!Push.registerNow(app)) "push_off" else api.testPush()
                }
                val text = when {
                    result == "sent" -> app.getString(R.string.test_push_sent)
                    result == "push_off" -> app.getString(R.string.test_push_off)
                    result == "no_token" -> app.getString(R.string.test_push_no_token)
                    else -> app.getString(R.string.test_push_failed, result)
                }
                _state.update { if (result == "sent") it.copy(message = text) else it.copy(error = text) }
            } catch (e: Exception) {
                if (e is Api.Error) fail(e)
                else _state.update { it.copy(error = app.getString(R.string.test_push_failed, "firebase: ${e.javaClass.simpleName}")) }
            }
            _state.update { it.copy(busy = false) }
        }
    }

    fun stopAutonomy() {
        val api = store.api() ?: return
        _state.update { it.copy(busy = true, error = null) }
        viewModelScope.launch {
            try {
                io { api.setAutonomy(false, null, null, null) }
                _state.update { it.copy(message = app.getString(R.string.autonomy_stopped)) }
            } catch (e: Exception) {
                fail(e)
            }
            _state.update { it.copy(busy = false) }
            sync(full = true)
        }
    }

    // ---- İzleme: polled every 5 s only while the screen is shown and the app is in front ----

    suspend fun runMonitor() {
        while (true) {
            if (_state.value.phase == Phase.SignedIn) {
                pollMonitor()
                if (updatesRunning()) refreshDevices()
            }
            delay(if (updatesRunning()) 3_000 else 5_000)
        }
    }

    /** Any device with an update in progress (from the device list or the last health poll). */
    fun updatesRunning(): Boolean =
        _state.value.devices.any { it.update?.running == true } || _monitor.value.items.any { it.update?.running == true }

    /** The devices list: while an update runs somewhere, refresh it every 3 s. */
    suspend fun runUpdateWatch() {
        while (true) {
            delay(3_000)
            if (_state.value.phase == Phase.SignedIn && _state.value.devices.any { it.update?.running == true }) refreshDevices()
        }
    }

    private suspend fun refreshDevices() {
        val api = store.api() ?: return
        try {
            val devices = io { api.devices() }
            _state.update { it.copy(devices = devices) }
        } catch (e: Exception) {
            if (e is Api.Error.Unauthorized) fail(e)
        }
    }

    // ---- Canlı Akış: a long poll, only while its tab is shown and the app is in front ----

    suspend fun runLive() {
        val generation = ++liveGeneration
        while (true) {
            if (_state.value.phase != Phase.SignedIn) {
                delay(3_000)
                continue
            }
            val api = store.api() ?: return
            val after = synchronized(liveCursor) { liveCursor.after }
            try {
                val page = io { api.liveActivity(after) }
                if (generation != liveGeneration) return
                val lines = synchronized(liveCursor) {
                    liveCursor.apply(page)
                    liveCursor.lines
                }
                _live.update { it.copy(lines = lines, forbidden = false, error = null, connected = true) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (generation != liveGeneration) return
                when {
                    e is Api.Error.Unauthorized -> {
                        fail(e)
                        return
                    }
                    e is Api.Error.Http && (e.status == 403 || e.code == "forbidden" || e.code == "admin_role_required") -> {
                        _live.update { it.copy(forbidden = true, connected = false) }
                        delay(30_000)
                    }
                    else -> {
                        _live.update { it.copy(error = errorText(app, e), connected = false) }
                        delay(3_000)
                    }
                }
            }
        }
    }

    fun clearLive() {
        val lines = synchronized(liveCursor) {
            liveCursor.clear()
            liveCursor.lines
        }
        _live.update { it.copy(lines = lines) }
    }

    fun refreshMonitor() = viewModelScope.launch {
        _monitor.update { it.copy(refreshing = true) }
        pollMonitor()
        sync(full = true)
        _monitor.update { it.copy(refreshing = false) }
    }

    private suspend fun pollMonitor() {
        val api = store.api() ?: return
        try {
            val items = io { api.fleetHealth() }
            val now = System.currentTimeMillis()
            val rates = mutableMapOf<String, NetRate>()
            synchronized(rateTracker) {
                rateTracker.retain(items.map { it.id }.toSet())
                for (item in items) {
                    val health = item.health
                    if (!tracksNetworkRate(item) || health == null) {
                        rateTracker.forget(item.id)
                        continue
                    }
                    val at = health.observedAt?.let(::parseTime)?.takeIf { it > 0 } ?: now
                    rateTracker.update(item.id, health.networkReceivedBytes, health.networkTransmittedBytes, at)
                        ?.let { rates[item.id] = it }
                }
            }
            _monitor.update { it.copy(items = items, rates = rates, loaded = true, error = null) }
        } catch (e: Exception) {
            if (e is Api.Error.Unauthorized) fail(e)
            else _monitor.update { it.copy(loaded = true, error = errorText(app, e)) }
        }
    }

    // ---- Yeniden başlat / Kapat (machine-power.ts) ----

    /** After the person typed the exact name: null when the server took it, else what went wrong. */
    suspend fun power(ref: PermissionRef, action: PowerAction, confirmName: String, delaySeconds: Int): String? {
        val api = store.api() ?: return app.getString(R.string.error_unauthorized)
        return try {
            io { api.power(ref, action, confirmName, delaySeconds) }
            val done = if (action == PowerAction.Shutdown) R.string.power_shutdown_requested else R.string.power_restart_requested
            _state.update { it.copy(message = app.getString(done)) }
            pollMonitor()
            null
        } catch (e: Exception) {
            if (e is Api.Error.Unauthorized) {
                fail(e)
                null
            } else {
                powerErrorRes(e)?.let(app::getString) ?: (e as? Api.Error.Http)?.code?.takeIf { it.contains(' ') } ?: errorText(app, e)
            }
        }
    }

    // ---- remote agent update ----

    /** One device (after the person confirmed). */
    /**
     * "Günlüğü sıfırla" (P6b), after the person confirmed it: moves the device's corrupt operation
     * journal aside and starts a fresh one; then reads the devices again.
     */
    fun resetOperationJournal(deviceId: String, deviceName: String) {
        val api = store.api() ?: return
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) { api.resetOperationJournal(deviceId) }
                _state.update { it.copy(message = app.getString(R.string.journal_reset_done, deviceName)) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) fail(e)
                else _state.update { it.copy(error = journalResetErrorText(app, e)) }
            }
            sync(full = true)
        }
    }

    /**
     * "Eski kaydı kaldır", after the person confirmed it: revokes an old record of a re-enrolled
     * machine (docs/DEVICE_IDENTITY.md); then reads the devices again.
     */
    fun removeOldRecord(deviceId: String, deviceName: String) {
        val api = store.api() ?: return
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) { api.revokeDevice(deviceId) }
                _state.update { it.copy(message = app.getString(R.string.superseded_removed, deviceName)) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                when {
                    e is Api.Error.Unauthorized -> fail(e)
                    e is Api.Error.Http && e.code == "device_online" ->
                        _state.update { it.copy(error = app.getString(R.string.superseded_remove_online)) }
                    e is Api.Error.Http && e.status == 403 -> _state.update { it.copy(error = app.getString(R.string.error_role)) }
                    else -> _state.update { it.copy(error = errorText(app, e)) }
                }
            }
            sync(full = true)
            pollMonitor()
        }
    }

    /** A message from a screen (shown as a snackbar). */
    fun showError(text: String) = _state.update { it.copy(error = text) }

    fun updateDevice(device: Device) {
        val api = store.api()
        if (api == null) {
            _state.update { it.copy(error = app.getString(R.string.update_failed_reason, device.name, "not signed in")) }
            return
        }
        if (device.id in _state.value.updating) return
        _state.update { it.copy(updating = it.updating + device.id, error = null) }
        viewModelScope.launch {
            val result = sendUpdate(api, device)
            when (result.outcome) {
                UpdateOutcome.Requested -> _state.update { it.copy(message = app.getString(R.string.update_requested, device.name)) }
                UpdateOutcome.Started -> _state.update { it.copy(message = app.getString(R.string.update_started, device.name)) }
                UpdateOutcome.NeedsRoot -> _state.update { it.copy(needsRoot = listOf(device.name)) }
                UpdateOutcome.Offline -> _state.update { it.copy(error = app.getString(R.string.update_offline, device.name)) }
                UpdateOutcome.Running -> _state.update { it.copy(message = app.getString(R.string.update_already_running)) }
                UpdateOutcome.Forbidden -> _state.update { it.copy(error = app.getString(R.string.error_role)) }
                UpdateOutcome.Failed -> _state.update {
                    if (it.phase != Phase.SignedIn) it else it.copy(error = app.getString(R.string.update_failed_reason, device.name, result.reason ?: "?"))
                }
            }
            _state.update { it.copy(updating = it.updating - device.id) }
            sync(full = true)
        }
    }

    /** "Update all": every online device with an update, after one confirmation. */
    fun updateAll() {
        val api = store.api() ?: return
        val devices = updatableDevices(_state.value.devices).filter { it.id !in _state.value.updating }
        if (devices.isEmpty()) return
        _state.update { it.copy(updating = it.updating + devices.map(Device::id), error = null) }
        viewModelScope.launch {
            val results = devices.map { it to sendUpdate(api, it) }
            val ok = results.count {
                val outcome = it.second.outcome
                outcome == UpdateOutcome.Requested || outcome == UpdateOutcome.Started || outcome == UpdateOutcome.Running
            }
            val needsRoot = results.filter { it.second.outcome == UpdateOutcome.NeedsRoot }.map { it.first.name }
            val offline = app.getString(R.string.update_reason_offline)
            val failed = results.mapNotNull { (device, result) ->
                when (result.outcome) {
                    UpdateOutcome.Failed -> "${device.name} (${result.reason ?: "?"})"
                    UpdateOutcome.Offline -> "${device.name} ($offline)"
                    else -> null
                }
            }
            val forbidden = results.any { it.second.outcome == UpdateOutcome.Forbidden }
            _state.update {
                it.copy(
                    updating = it.updating - devices.map(Device::id).toSet(),
                    needsRoot = needsRoot,
                    message = if (ok > 0) app.getString(R.string.update_all_done, ok) else it.message,
                    error = when {
                        forbidden -> app.getString(R.string.error_role)
                        failed.isNotEmpty() -> app.getString(R.string.update_all_failed, failed.joinToString(", "))
                        else -> null
                    },
                )
            }
            sync(full = true)
        }
    }

    /** Never throws (except cancellation); a failure comes back with its reason for the message. */
    private suspend fun sendUpdate(api: Api, device: Device): UpdateResult = try {
        val status = io { api.updateDevice(device.id) }
        val outcome = updateOutcome(status)
        UpdateResult(outcome, if (outcome == UpdateOutcome.Failed) unexpectedUpdateReply(status) else null)
    } catch (e: CancellationException) {
        throw e
    } catch (e: Api.Error.Unauthorized) {
        fail(e)
        UpdateResult(UpdateOutcome.Failed, updateFailureReason(e))
    } catch (e: Api.Error) {
        UpdateResult(updateOutcome(e), updateFailureReason(e))
    } catch (e: Exception) {
        UpdateResult(UpdateOutcome.Failed, updateFailureReason(e))
    }

    fun dismissNeedsRoot() = _state.update { it.copy(needsRoot = emptyList()) }

    // ---- settings ----

    var confirmWithBiometrics: Boolean
        get() = store.confirmWithBiometrics
        set(value) {
            store.confirmWithBiometrics = value
        }

    /** The İzleme filter chip, remembered across launches. */
    var fleetFilter: FleetFilter
        get() = FleetFilter.parse(store.fleetFilter)
        set(value) {
            store.fleetFilter = value.name
        }

    /** Wait a moment, for the first frame after a sign-in. */
    suspend fun settle() = delay(50)

    // ---- Süreçler: polled every 5 s only while the screen is shown and the app is in front ----

    suspend fun runProcesses(deviceId: String) {
        if (_processes.value.deviceId != deviceId) _processes.value = ProcessesState(deviceId = deviceId)
        while (true) {
            if (_state.value.phase == Phase.SignedIn) pollProcesses(deviceId)
            delay(5_000)
        }
    }

    fun refreshProcesses(deviceId: String) = viewModelScope.launch {
        _processes.update { it.copy(refreshing = true) }
        pollProcesses(deviceId)
        _processes.update { it.copy(refreshing = false) }
    }

    private suspend fun pollProcesses(deviceId: String) {
        val api = store.api() ?: return
        try {
            val list = io { api.processes(deviceId) }
            _processes.update {
                if (it.deviceId != deviceId) it
                else it.copy(items = list.items, observedAt = list.observedAt, loaded = true, error = null)
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (e is Api.Error.Unauthorized) {
                fail(e)
                return
            }
            _processes.update { if (it.deviceId != deviceId) it else it.copy(loaded = true, error = processErrorText(e)) }
        }
    }

    /** The person's language; a device's own reason (422) is shown as the server wrote it. */
    private fun processErrorText(e: Throwable): String {
        if (e !is Api.Error.Http) return errorText(app, e)
        return when (processError(e.status, e.code)) {
            ProcessError.Offline -> app.getString(R.string.processes_offline)
            ProcessError.NotFound -> app.getString(R.string.processes_not_found)
            ProcessError.Forbidden -> app.getString(R.string.error_role)
            ProcessError.Device -> processErrorDetail(e.code, e.serverMessage)
            ProcessError.Other -> errorText(app, e)
        }
    }

    /** Ends one process (after the person confirmed), then lists again. */
    fun killProcess(deviceId: String, process: ProcessInfo) {
        val api = store.api() ?: return
        if (process.pid in _processes.value.killing) return
        _processes.update { it.copy(killing = it.killing + process.pid) }
        viewModelScope.launch {
            try {
                io { api.killProcess(deviceId, process) }
                _state.update { it.copy(message = app.getString(R.string.process_killed, process.label, process.pid)) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) fail(e)
                else _state.update { it.copy(error = app.getString(R.string.process_kill_failed, processErrorText(e))) }
            } finally {
                _processes.update { it.copy(killing = it.killing - process.pid) }
            }
            pollProcesses(deviceId)
        }
    }

    // ---- Konteynerler: polled every 10 s only while the screen is shown and the app is in front ----
    // [ref]: an agent device or a shared SSH server (the same routes under /api/ssh-targets/{target_id}).

    /** Whether a shared SSH server is read-only (GET /api/ssh-targets); null when it cannot be read now. */
    private suspend fun readSshReadonly(ref: PermissionRef): Boolean? {
        if (ref.kind != PermissionKind.Ssh) return false
        val api = store.api() ?: return null
        return try {
            sshReadonly(ref, io { api.sshTargets() })
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            null
        }
    }

    private suspend fun loadContainersReadonly(ref: PermissionRef) {
        val readonly = readSshReadonly(ref) ?: return
        _containers.update { if (it.ref != ref) it else it.copy(readonly = readonly) }
    }

    suspend fun runContainers(ref: PermissionRef) {
        if (_containers.value.ref != ref) _containers.value = ContainersState(ref = ref)
        if (_state.value.phase == Phase.SignedIn) loadContainersReadonly(ref)
        while (true) {
            if (_state.value.phase == Phase.SignedIn) pollContainers(ref)
            delay(10_000)
        }
    }

    fun refreshContainers(ref: PermissionRef) = viewModelScope.launch {
        _containers.update { it.copy(refreshing = true) }
        loadContainersReadonly(ref)
        pollContainers(ref)
        _containers.update { it.copy(refreshing = false) }
    }

    private suspend fun pollContainers(ref: PermissionRef) {
        val api = store.api() ?: return
        try {
            val list = io { api.containers(ref) }
            _containers.update { if (it.ref != ref) it else it.copy(list = list, loaded = true, error = null) }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (e is Api.Error.Unauthorized) {
                fail(e)
                return
            }
            _containers.update { if (it.ref != ref) it else it.copy(loaded = true, error = containerErrorText(e, ref)) }
        }
    }

    /** The person's language; the agent's or gateway's own reason (422) is shown as it wrote it. */
    private fun containerErrorText(e: Throwable, ref: PermissionRef): String {
        if (e !is Api.Error.Http) return errorText(app, e)
        return when (containerError(e.status, e.code, ssh = ref.kind == PermissionKind.Ssh, reason = e.reason)) {
            ContainerError.Offline -> app.getString(R.string.containers_offline)
            ContainerError.ConnectorOffline -> app.getString(R.string.ssh_connector_offline)
            ContainerError.Forbidden -> app.getString(R.string.containers_forbidden)
            ContainerError.Invalid -> app.getString(R.string.containers_invalid)
            ContainerError.NotFound -> app.getString(R.string.processes_not_found)
            ContainerError.SshNotFound -> app.getString(R.string.ssh_target_not_found)
            ContainerError.Readonly -> serverErrorText(e.code, e.serverMessage) ?: app.getString(R.string.ssh_readonly_notice)
            ContainerError.Device -> e.code.ifBlank { e.serverMessage.orEmpty() }
            ContainerError.Other -> errorText(app, e)
        }
    }

    /** A refused change on a read-only server: hide the buttons from now on. */
    private fun markReadonly(e: Exception, ref: PermissionRef) {
        if (e !is Api.Error.Http || containerError(e.status, e.code, ref.kind == PermissionKind.Ssh, e.reason) != ContainerError.Readonly) return
        _containers.update { if (it.ref != ref) it else it.copy(readonly = true) }
        _services.update { if (it.ref != ref) it else it.copy(readonly = true) }
    }

    /** Starts, stops or restarts one container (after the person confirmed), then lists again. */
    fun containerAction(ref: PermissionRef, container: ContainerInfo, action: ContainerAction) {
        val api = store.api() ?: return
        if (container.id in _containers.value.busy) return
        _containers.update { it.copy(busy = it.busy + container.id) }
        viewModelScope.launch {
            try {
                val state = io { api.containerAction(ref, container, action) }
                val label = app.getString(
                    containerStateLabel(
                        state ?: when (action) {
                            ContainerAction.Stop -> ContainerState.Exited
                            else -> ContainerState.Running
                        },
                    ),
                )
                _state.update { it.copy(message = app.getString(R.string.container_action_done, container.label, label)) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) fail(e)
                else {
                    markReadonly(e, ref)
                    _state.update { it.copy(error = app.getString(R.string.container_action_failed, containerErrorText(e, ref))) }
                }
            } finally {
                _containers.update { it.copy(busy = it.busy - container.id) }
            }
            pollContainers(ref)
        }
    }

    fun openContainerLogs(ref: PermissionRef, container: ContainerInfo) {
        _containerLogs.value = ContainerLogsState(ref = ref, container = container)
        loadContainerLogs()
    }

    fun closeContainerLogs() {
        _containerLogs.value = ContainerLogsState()
    }

    fun setContainerLogTail(tail: Int) {
        _containerLogs.update { it.copy(tail = clampTail(tail)) }
        loadContainerLogs()
    }

    fun loadContainerLogs() {
        val current = _containerLogs.value
        val ref = current.ref ?: return
        val container = current.container ?: return
        val api = store.api() ?: return
        _containerLogs.update { it.copy(loading = true) }
        viewModelScope.launch {
            val tail = current.tail
            val result = runCatching { io { api.containerLogs(ref, container, tail) } }
            val error = result.exceptionOrNull()
            if (error is CancellationException) throw error
            if (error is Api.Error.Unauthorized) {
                fail(error)
                return@launch
            }
            val errorText = error?.let { containerErrorText(it, ref) }
            _containerLogs.update { now ->
                when {
                    now.container?.id != container.id || now.ref != ref || now.tail != tail -> now
                    errorText != null -> now.copy(loading = false, error = errorText)
                    else -> now.copy(logs = result.getOrNull(), loading = false, error = null)
                }
            }
        }
    }

    // ---- Servisler: polled every 10 s only while the screen is shown and the app is in front ----

    private suspend fun loadServicesReadonly(ref: PermissionRef) {
        val readonly = readSshReadonly(ref) ?: return
        _services.update { if (it.ref != ref) it else it.copy(readonly = readonly) }
    }

    suspend fun runServices(ref: PermissionRef) {
        if (_services.value.ref != ref) _services.value = ServicesState(ref = ref)
        if (_state.value.phase == Phase.SignedIn) loadServicesReadonly(ref)
        while (true) {
            if (_state.value.phase == Phase.SignedIn) pollServices(ref)
            delay(10_000)
        }
    }

    fun refreshServices(ref: PermissionRef) = viewModelScope.launch {
        _services.update { it.copy(refreshing = true) }
        loadServicesReadonly(ref)
        pollServices(ref)
        _services.update { it.copy(refreshing = false) }
    }

    private suspend fun pollServices(ref: PermissionRef) {
        val api = store.api() ?: return
        try {
            val list = io { api.services(ref) }
            _services.update { if (it.ref != ref) it else it.copy(list = list, loaded = true, error = null) }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (e is Api.Error.Unauthorized) {
                fail(e)
                return
            }
            // Also a Windows or macOS device, or one without systemd: the agent's reason (422) as the empty state.
            _services.update { if (it.ref != ref) it else it.copy(loaded = true, error = containerErrorText(e, ref)) }
        }
    }

    /** Starts, stops, restarts, enables or disables one service (after the person confirmed), then lists again. */
    fun serviceAction(ref: PermissionRef, unit: ServiceUnit, action: ServiceAction) {
        val api = store.api() ?: return
        if (unit.unit in _services.value.busy) return
        _services.update { it.copy(busy = it.busy + unit.unit) }
        viewModelScope.launch {
            try {
                val result = io { api.serviceAction(ref, unit, action) }
                val label = app.getString(serviceOutcomeLabel(serviceOutcome(action, result), windows = isWindowsServiceName(unit.unit)))
                _state.update { it.copy(message = app.getString(R.string.container_action_done, unit.label, label)) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) fail(e)
                else {
                    markReadonly(e, ref)
                    _state.update { it.copy(error = app.getString(R.string.container_action_failed, containerErrorText(e, ref))) }
                }
            } finally {
                _services.update { it.copy(busy = it.busy - unit.unit) }
            }
            pollServices(ref)
        }
    }

    /** A device's or a shared SSH server's journal (the same route under its base path). */
    fun openServiceLogs(ref: PermissionRef, unit: ServiceUnit) {
        _serviceLogs.value = ServiceLogsState(ref = ref, unit = unit)
        loadServiceLogs()
    }

    fun closeServiceLogs() {
        _serviceLogs.value = ServiceLogsState()
    }

    fun setServiceLogWindow(minutes: Int) {
        _serviceLogs.update { it.copy(sinceMinutes = minutes.coerceIn(1, 10080)) }
        loadServiceLogs()
    }

    fun setServiceLogLevel(level: ServiceLogLevel) {
        _serviceLogs.update { it.copy(level = level) }
        loadServiceLogs()
    }

    fun loadServiceLogs() {
        val current = _serviceLogs.value
        val ref = current.ref ?: return
        val unit = current.unit ?: return
        val api = store.api() ?: return
        _serviceLogs.update { it.copy(loading = true) }
        viewModelScope.launch {
            val minutes = current.sinceMinutes
            val level = current.level
            val result = runCatching { io { api.serviceLogs(ref, unit, minutes, level) } }
            val error = result.exceptionOrNull()
            if (error is CancellationException) throw error
            if (error is Api.Error.Unauthorized) {
                fail(error)
                return@launch
            }
            // 422: the agent's system logs are turned off; its message is shown. SSH: not found / computer offline in words.
            val errorText = error?.let { containerErrorText(it, ref) }
            _serviceLogs.update { now ->
                when {
                    now.unit?.unit != unit.unit || now.ref != ref || now.sinceMinutes != minutes || now.level != level -> now
                    errorText != null -> now.copy(loading = false, error = errorText)
                    else -> now.copy(logs = result.getOrNull(), loading = false, error = null)
                }
            }
        }
    }

    // ---- Zamanlanmış görevler ----

    /** While the screen is shown: the list now, then every 15 s (last run and next run change on the server). */
    suspend fun runScheduled() {
        while (true) {
            if (_state.value.phase == Phase.SignedIn) loadScheduled()
            delay(15_000)
        }
    }

    fun refreshScheduled() = viewModelScope.launch {
        _scheduled.update { it.copy(refreshing = true) }
        loadScheduled()
        refreshDevices()
        _scheduled.update { it.copy(refreshing = false) }
    }

    private suspend fun loadScheduled() {
        val api = store.api() ?: return
        try {
            val tasks = io { api.scheduledTasks() }
            _scheduled.update { it.copy(tasks = tasks, loaded = true, error = null) }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (e is Api.Error.Unauthorized) fail(e)
            else _scheduled.update { it.copy(loaded = true, error = taskErrorText(e)) }
        }
    }

    fun taskErrorText(e: Throwable): String {
        if (e !is Api.Error.Http) return errorText(app, e)
        return when (taskErrorKind(e.status, e.code, e.serverMessage)) {
            TaskErrorKind.ReadOnly -> app.getString(R.string.tasks_read_only)
            TaskErrorKind.Unsupported -> app.getString(R.string.tasks_unsupported)
            TaskErrorKind.Billing -> app.getString(R.string.tasks_billing)
            TaskErrorKind.Invalid -> e.serverMessage.orEmpty()
            TaskErrorKind.Limit -> e.serverMessage ?: errorText(app, e)
            TaskErrorKind.Other -> errorText(app, e)
        }
    }

    /** Runs one action on a task; its error goes to the snackbar. */
    private fun taskAction(task: ScheduledTask, action: (Api) -> Unit, done: () -> String) {
        val api = store.api() ?: return
        if (task.id in _scheduled.value.busy) return
        _scheduled.update { it.copy(busy = it.busy + task.id) }
        viewModelScope.launch {
            try {
                io { action(api) }
                _state.update { it.copy(message = done()) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) fail(e)
                else _state.update { it.copy(error = taskErrorText(e)) }
            } finally {
                _scheduled.update { it.copy(busy = it.busy - task.id) }
            }
            loadScheduled()
        }
    }

    fun setTaskEnabled(task: ScheduledTask, enabled: Boolean) = taskAction(
        task, { it.updateScheduledTask(task.id, org.json.JSONObject().put("enabled", enabled)) },
    ) { app.getString(if (enabled) R.string.task_enabled_message else R.string.task_disabled_message, task.name) }

    fun runTaskNow(task: ScheduledTask) = taskAction(task, { it.runScheduledTask(task.id) }) {
        app.getString(if (task.target.isSsh) R.string.task_queued_ssh else R.string.task_queued_device, task.name)
    }

    fun deleteTask(task: ScheduledTask) = taskAction(task, { it.deleteScheduledTask(task.id) }) {
        app.getString(R.string.task_deleted, task.name)
    }

    /** The last runs of a task (newest first); the error text on failure. */
    suspend fun taskRuns(task: ScheduledTask): Result<List<TaskRun>> {
        val api = store.api() ?: return Result.failure(Api.Error.Unauthorized)
        return try {
            Result.success(io { api.scheduledTaskRuns(task.id) })
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (e is Api.Error.Unauthorized) fail(e)
            Result.failure(e)
        }
    }

    /** The server's next run times for the form's preview; failure carries the error. */
    suspend fun previewSchedule(schedule: TaskSchedule, timezone: String): Result<List<Long>> {
        val api = store.api() ?: return Result.failure(Api.Error.Unauthorized)
        return try {
            Result.success(io { api.previewSchedule(schedule, timezone) })
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Result.failure(e)
        }
    }

    /**
     * Creates ([existing] null) or saves a task. [done] gets null when saved, else the error text
     * (the form stays open with what was typed, as on Windows).
     */
    fun saveTask(existing: ScheduledTask?, draft: TaskDraft, done: (String?) -> Unit) {
        val api = store.api() ?: return
        if (_scheduled.value.saving) return
        _scheduled.update { it.copy(saving = true) }
        viewModelScope.launch {
            val error = try {
                io { if (existing == null) api.createScheduledTask(draft) else api.updateScheduledTask(existing.id, draft.toJson()) }
                val name = draft.name.trim()
                _state.update { it.copy(message = app.getString(if (existing == null) R.string.task_created else R.string.task_saved, name)) }
                null
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) fail(e)
                taskErrorText(e)
            }
            _scheduled.update { it.copy(saving = false) }
            done(error)
            if (error == null) loadScheduled()
        }
    }
}
