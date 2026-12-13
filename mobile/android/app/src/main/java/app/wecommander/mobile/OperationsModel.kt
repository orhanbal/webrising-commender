package app.wecommander.mobile

import android.app.Application
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** İşlemler (V2 B03): the list, its filters, one operation's details and the badge count. */
data class OperationsState(
    /** The screen is open (it refreshes every 10 s while it is). */
    val open: Boolean = false,
    /** Opened from a device card: only that device or SSH server (its id as the server uses it). */
    val deviceId: String? = null,
    val filter: OperationFilter = OperationFilter.All,
    val items: List<Operation> = emptyList(),
    val loaded: Boolean = false,
    val loading: Boolean = false,
    val error: String? = null,
    /** UNKNOWN + recent INTERRUPTED of the whole organization: the count on Onaylar. */
    val attention: Int = 0,
    /** "Ayrıntılar" open for this operation (over the list). */
    val detailsId: String? = null,
    val details: Operation? = null,
    val detailsLoading: Boolean = false,
    val detailsError: String? = null,
) {
    val shown: List<Operation> get() = filterOperations(items, filter)
}

/**
 * Reads the organization's operations every 30 s while the app is in front (the badge) and every
 * 10 s while the screen is open, plus Yenile. Never sends anything that runs an operation.
 */
class OperationsModel(
    private val app: Application,
    private val scope: CoroutineScope,
    private val api: () -> Api?,
    /** A 401: sign out. */
    private val unauthorized: (Throwable) -> Unit,
) {
    private val _state = MutableStateFlow(OperationsState())
    val state: StateFlow<OperationsState> = _state.asStateFlow()
    @Volatile
    private var polledAt = 0L
    private val lock = Mutex()
    private var seq = 0
    private var detailsSeq = 0

    fun reset() {
        seq++
        detailsSeq++
        _state.value = OperationsState()
    }

    /** While the app is in front: the badge every 30 s, the open list every 10 s. */
    suspend fun runWhileOpen() {
        while (true) {
            if (_state.value.open || System.currentTimeMillis() - polledAt >= BADGE_EVERY_MS) poll()
            delay(OPEN_EVERY_MS)
        }
    }

    /** Opens the screen: every device, or only [deviceId] (from a device card). The filter is kept. */
    fun open(deviceId: String? = null) {
        val current = _state.value
        if (!current.open || current.deviceId != deviceId) {
            seq++
            _state.value = current.copy(
                open = true, deviceId = deviceId, items = emptyList(), loaded = false, error = null,
                detailsId = null, details = null, detailsError = null,
            )
        }
        refresh()
    }

    fun close() {
        seq++
        detailsSeq++
        _state.update { it.copy(open = false, deviceId = null, items = emptyList(), loaded = false, error = null, detailsId = null, details = null, detailsError = null) }
    }

    fun setFilter(filter: OperationFilter) = _state.update { it.copy(filter = filter) }

    fun refresh() {
        _state.update { it.copy(loading = true) }
        scope.launch { poll() }
    }

    private suspend fun poll() {
        val api = api() ?: return
        lock.withLock {
            polledAt = System.currentTimeMillis()
            val mine = seq
            val current = _state.value
            try {
                val all = withContext(Dispatchers.IO) { api.operations() }
                val now = System.currentTimeMillis()
                val device = current.deviceId
                val list = when {
                    !current.open -> null
                    device == null -> all.items
                    else -> withContext(Dispatchers.IO) { api.operations(device) }.items
                }
                if (mine != seq) return
                _state.update {
                    it.copy(
                        attention = operationAttentionCount(all.items, now),
                        items = list ?: it.items,
                        loaded = it.loaded || list != null,
                        loading = false,
                        error = null,
                    )
                }
                if (current.open && current.detailsId != null) loadDetails()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) unauthorized(e)
                if (mine == seq) _state.update { it.copy(loading = false, error = if (it.open) errorFor(e) else it.error) }
            }
        }
    }

    fun openDetails(id: String) {
        detailsSeq++
        val item = _state.value.items.firstOrNull { it.id == id }
        _state.update { it.copy(detailsId = id, details = item, detailsError = null) }
        loadDetails()
    }

    fun closeDetails() {
        detailsSeq++
        _state.update { it.copy(detailsId = null, details = null, detailsError = null, detailsLoading = false) }
    }

    fun loadDetails() {
        val id = _state.value.detailsId ?: return
        val api = api() ?: return
        val mine = ++detailsSeq
        _state.update { it.copy(detailsLoading = true) }
        scope.launch {
            try {
                val item = withContext(Dispatchers.IO) { api.operation(id) }
                if (mine == detailsSeq) _state.update { it.copy(details = item, detailsLoading = false, detailsError = null) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) unauthorized(e)
                if (mine == detailsSeq) _state.update { it.copy(detailsLoading = false, detailsError = errorFor(e)) }
            }
        }
    }

    private fun errorFor(e: Throwable): String {
        if (e is Api.Error.Http) {
            // A 404 without a code: a gateway from before the operations routes.
            if (e.status == 404 && e.code.isEmpty()) return app.getString(R.string.operations_unsupported)
            if (e.code == "operation_not_found") return app.getString(R.string.operations_not_found)
        }
        return errorText(app, e)
    }

    companion object {
        const val OPEN_EVERY_MS = 10_000L
        const val BADGE_EVERY_MS = 30_000L
    }
}
