package app.wecommander.mobile

import android.app.Application
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Geçmiş (INF-15) of one device or shared SSH server ([ref]) over [range]. */
data class HistoryState(
    val ref: PermissionRef? = null,
    val range: String = METRIC_DEFAULT_RANGE,
    val loading: Boolean = false,
    val history: MetricHistory? = null,
    val error: String? = null,
)

/** Reads the history when the screen opens, when the range changes and on Yenile (no polling). */
class HistoryModel(
    private val app: Application,
    private val scope: CoroutineScope,
    private val api: () -> Api?,
    /** A 401: sign out. */
    private val unauthorized: (Throwable) -> Unit,
) {
    private val _state = MutableStateFlow(HistoryState())
    val state: StateFlow<HistoryState> = _state.asStateFlow()
    private var seq = 0

    fun reset() {
        seq++
        _state.value = HistoryState()
    }

    /** Opens the screen for [ref] (a new subject starts empty, with the range kept) and reads it. */
    fun open(ref: PermissionRef) {
        if (_state.value.ref != ref) _state.value = HistoryState(ref = ref, range = _state.value.range)
        refresh()
    }

    fun setRange(range: String) {
        if (!isMetricRange(range) || range == _state.value.range) return
        _state.update { it.copy(range = range, history = null, error = null) }
        refresh()
    }

    fun refresh() {
        val ref = _state.value.ref ?: return
        val range = _state.value.range
        val api = api() ?: return
        val mine = ++seq
        _state.update { it.copy(loading = true, error = null) }
        scope.launch {
            try {
                val history = withContext(Dispatchers.IO) { api.metricHistory(ref, range) }
                if (mine == seq) _state.update { it.copy(loading = false, history = history) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) unauthorized(e)
                if (mine == seq) _state.update { it.copy(loading = false, history = null, error = errorFor(e, ref)) }
            }
        }
    }

    private fun errorFor(e: Throwable, ref: PermissionRef): String {
        if (e is Api.Error.Http) {
            // A 404 without a code: a gateway from before the history routes.
            if (e.status == 404 && e.code.isEmpty()) return app.getString(R.string.history_unsupported)
            if (e.code == "connector_offline") return app.getString(R.string.ssh_connector_offline)
            if (e.status == 404) return app.getString(if (ref.kind == PermissionKind.Ssh) R.string.ssh_target_not_found else R.string.processes_not_found)
        }
        return errorText(app, e)
    }
}
