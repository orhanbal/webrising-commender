package app.wecommander.mobile

import android.app.Application
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Ağ ve güvenlik of one device or shared SSH server ([ref]). Each section keeps its own error so the
 * other still shows: [securityError] replaces the checks, [networkError] the firewall and ports, and
 * a part the machine could not read ([NetworkReport.portsError] / [NetworkReport.firewallError]) only its section.
 */
data class NetworkState(
    val ref: PermissionRef? = null,
    val loading: Boolean = false,
    val loaded: Boolean = false,
    val security: SecuritySummary? = null,
    val securityError: String? = null,
    val network: NetworkReport? = null,
    val networkError: String? = null,
    /** "Yalnız dışa açık". */
    val exposedOnly: Boolean = false,
)

/** Reads the screen when it opens and on Yenile (no polling: the checks are not cheap on the machine). */
class NetworkModel(
    private val app: Application,
    private val scope: CoroutineScope,
    private val api: () -> Api?,
    /** A 401: sign out. */
    private val unauthorized: (Throwable) -> Unit,
) {
    private val _state = MutableStateFlow(NetworkState())
    val state: StateFlow<NetworkState> = _state.asStateFlow()
    private var seq = 0

    fun reset() {
        seq++
        _state.value = NetworkState()
    }

    /** Opens the screen for [ref] (a new subject starts empty) and reads it. */
    fun open(ref: PermissionRef) {
        if (_state.value.ref != ref) _state.value = NetworkState(ref = ref)
        refresh()
    }

    fun setExposedOnly(on: Boolean) = _state.update { it.copy(exposedOnly = on) }

    fun refresh() {
        val ref = _state.value.ref ?: return
        val api = api() ?: return
        val mine = ++seq
        _state.update { it.copy(loading = true) }
        scope.launch {
            val (security, network) = coroutineScope {
                val s = async { attempt { api.security(ref) } }
                val n = async { attempt { api.network(ref) } }
                s.await() to n.await()
            }
            if (mine != seq || _state.value.ref != ref) return@launch
            listOf(security.exceptionOrNull(), network.exceptionOrNull()).firstOrNull { it is Api.Error.Unauthorized }?.let {
                unauthorized(it)
                return@launch
            }
            val ssh = ref.kind == PermissionKind.Ssh
            _state.update {
                it.copy(
                    loading = false,
                    loaded = true,
                    security = security.getOrNull(),
                    securityError = security.exceptionOrNull()?.let { e -> errorFor(e, ssh) },
                    network = network.getOrNull()?.let(::withPartTexts),
                    networkError = network.exceptionOrNull()?.let { e -> errorFor(e, ssh) },
                )
            }
        }
    }

    private suspend fun <T> attempt(block: () -> T): Result<T> = try {
        Result.success(withContext(Dispatchers.IO) { block() })
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        Result.failure(e)
    }

    /** A failed part's code in words (its message as sent when it is not a known code). */
    private fun withPartTexts(r: NetworkReport): NetworkReport = r.copy(
        portsError = r.portsError?.let(::partText),
        firewallError = r.firewallError?.let(::partText),
    )

    private fun partText(code: String): String {
        if (code.isBlank()) return app.getString(R.string.network_part_failed)
        val label = networkErrorLabel(networkError(0, code))
        return if (label != null) app.getString(label) else code
    }

    /** The person's language; the gateway's or machine's own sentence (422) as it wrote it. */
    private fun errorFor(e: Throwable, ssh: Boolean): String {
        if (e !is Api.Error.Http) return errorText(app, e)
        val kind = networkError(e.status, e.code, ssh, e.reason)
        networkErrorLabel(kind)?.let { return app.getString(it) }
        return when (kind) {
            NetworkError.Device -> serverErrorText(e.code, e.serverMessage) ?: errorText(app, e)
            else -> errorText(app, e)
        }
    }
}
