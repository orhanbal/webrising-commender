package app.wecommander.mobile

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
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
            _state.update { it.copy(pending = pending, loaded = true, error = null) }
            // A request decided elsewhere leaves this phone's notifications too.
            pending.map { it.id }.toSet().let { open ->
                previousPending.filter { it !in open }.forEach { Notifications.cancelApproval(app, it) }
                previousPending = open
            }
        } catch (e: Exception) {
            fail(e)
        }
    }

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

    /**
     * Applies one device's changed AI permissions (level null = trust unchanged), narrowing
     * first, as the desktop apps do: a refused widening then leaves nothing half-widened.
     */
    fun setDevicePermissions(
        device: Device, level: String?, minutes: Int?, root: Boolean, safetyNet: Boolean, password: String?,
        done: (Boolean) -> Unit,
    ) {
        val api = store.api() ?: return
        _state.update { it.copy(busy = true, error = null) }
        viewModelScope.launch {
            val ok = try {
                io {
                    val wasRoot = device.runAs == "root"
                    val hadNet = device.safetyNet
                    if (wasRoot && !root) api.setRunAs(device.id, false, null)
                    if (!hadNet && safetyNet) api.setSafetyNet(device.id, true, null)
                    if (level != null) api.setTrust(device.id, level, if (level == "full") minutes else null, password)
                    if (!wasRoot && root) api.setRunAs(device.id, true, password)
                    if (hadNet && !safetyNet) api.setSafetyNet(device.id, false, password)
                }
                _state.update { it.copy(message = app.getString(R.string.permissions_saved)) }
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

    // ---- settings ----

    var confirmWithBiometrics: Boolean
        get() = store.confirmWithBiometrics
        set(value) {
            store.confirmWithBiometrics = value
        }

    /** Wait a moment, for the first frame after a sign-in. */
    suspend fun settle() = delay(50)
}
