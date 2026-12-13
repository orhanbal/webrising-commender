package app.wecommander.mobile

import android.app.Application
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/** Öneriler (P6b): the list, its filters, one proposal's details, the decision in flight and the badge count. */
data class RemediationsState(
    /** The screen is open (it refreshes every 5 s while it is). */
    val open: Boolean = false,
    /** Opened from a device card: only that agent device's proposals. */
    val deviceId: String? = null,
    val filter: RemediationFilter = RemediationFilter.All,
    val items: List<Remediation> = emptyList(),
    val loaded: Boolean = false,
    val loading: Boolean = false,
    val error: String? = null,
    /** PROPOSED and not expired, of the whole organization: the count on Onaylar. */
    val pending: Int = 0,
    /** The details open for this proposal (over the list). */
    val detailsId: String? = null,
    val details: Remediation? = null,
    val detailsLoading: Boolean = false,
    val detailsError: String? = null,
    /** Onayla / Reddet / İptal sent, waiting for the server. */
    val busy: Boolean = false,
    /** The server's refusal of the last decision, shown on the details. */
    val actionError: String? = null,
    /** AI device-removal proposals of the organization (pending and recent). */
    val removals: List<DeviceRemoval> = emptyList(),
    /** Removal proposals that wait for a decision: added to the count on Onaylar. */
    val removalsPending: Int = 0,
    /** This person may "Onayla ve kaldır" (an admin in the app); the button is hidden otherwise. */
    val canApproveRemovals: Boolean = false,
    /** The removal proposal whose decision is in flight. */
    val removalBusy: String? = null,
    /** The server's refusal of the last removal decision. */
    val removalError: String? = null,
) {
    val shown: List<Remediation> get() = filterRemediations(items, filter)

    /** Everything on Öneriler that waits for a person: the badge. */
    val totalPending: Int get() = pending + removalsPending
}

/**
 * Reads the organization's proposals every 30 s while the app is in front (the badge) and every
 * 5 s while the screen is open, plus Yenile. Approve, reject and cancel only on the person's tap.
 */
class RemediationsModel(
    private val app: Application,
    private val scope: CoroutineScope,
    private val api: () -> Api?,
    /** A 401: sign out. */
    private val unauthorized: (Throwable) -> Unit,
) {
    private val _state = MutableStateFlow(RemediationsState())
    val state: StateFlow<RemediationsState> = _state.asStateFlow()
    @Volatile
    private var polledAt = 0L
    private val lock = Mutex()
    private var seq = 0
    private var detailsSeq = 0

    fun reset() {
        seq++
        detailsSeq++
        _state.value = RemediationsState()
    }

    /** While the app is in front: the badge every 30 s, the open list every 5 s, and at once after a push. */
    suspend fun runWhileOpen() {
        while (true) {
            if (_state.value.open || System.currentTimeMillis() - polledAt >= BADGE_EVERY_MS) poll()
            if (withTimeoutOrNull(OPEN_EVERY_MS) { Events.refresh.first() } != null) polledAt = 0L
        }
    }

    /**
     * Opens the screen: every device, or only [deviceId] (from a device card); with [id], straight on
     * that proposal's details (a tapped notification).
     */
    fun open(id: String? = null, deviceId: String? = null) {
        val current = _state.value
        if (!current.open || current.deviceId != deviceId) {
            seq++
            _state.update {
                it.copy(
                    open = true, deviceId = deviceId, items = emptyList(), loaded = false, error = null,
                    detailsId = null, details = null, detailsError = null, actionError = null,
                )
            }
        }
        if (id != null && remediationPath(id) != null) openDetails(id.lowercase())
        refresh()
    }

    fun close() {
        seq++
        detailsSeq++
        _state.update {
            it.copy(
                open = false, deviceId = null, items = emptyList(), loaded = false, error = null,
                detailsId = null, details = null, detailsError = null, actionError = null,
            )
        }
    }

    fun setFilter(filter: RemediationFilter) = _state.update { it.copy(filter = filter) }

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
                // pendingCount is the organization's either way; the items are one device's when opened from its card.
                val page = withContext(Dispatchers.IO) { api.remediations(if (current.open) current.deviceId else null) }
                if (mine != seq) return
                _state.update {
                    it.copy(
                        pending = page.pendingCount,
                        items = if (it.open) page.items else it.items,
                        loaded = it.loaded || it.open,
                        loading = false,
                        error = null,
                    )
                }
                if (current.open && current.detailsId != null) loadDetails()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) unauthorized(e)
                // A gateway from before the routes: no count, and the open screen says so.
                if (e is Api.Error.Http && e.status == 404 && e.code.isEmpty()) _state.update { it.copy(pending = 0) }
                if (mine == seq) _state.update { it.copy(loading = false, error = if (it.open) errorFor(e) else it.error) }
            }
            pollRemovals(api, mine)
        }
    }

    /** The device-removal proposals; a gateway without the route shows none. */
    private suspend fun pollRemovals(api: Api, mine: Int) {
        try {
            val page = withContext(Dispatchers.IO) { api.deviceRemovals() }
            if (mine != seq) return
            _state.update {
                it.copy(
                    removals = page.items,
                    removalsPending = page.pendingCount,
                    canApproveRemovals = page.canApprove,
                )
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (e is Api.Error.Unauthorized) unauthorized(e)
            if (e is Api.Error.Http && e.status == 404 && e.code.isEmpty()) {
                _state.update { it.copy(removals = emptyList(), removalsPending = 0, canApproveRemovals = false) }
            }
        }
    }

    /** "Onayla ve kaldır", after the confirmation dialog (admin in the app; the server re-checks that the device is offline). */
    fun approveRemoval(id: String) = decideRemoval(id) { it.approveDeviceRemoval(id) }

    fun rejectRemoval(id: String, reason: String?) = decideRemoval(id) { it.rejectDeviceRemoval(id, reason) }

    private fun decideRemoval(id: String, call: (Api) -> DeviceRemoval) {
        val api = api() ?: return
        if (_state.value.removalBusy != null) return
        _state.update { it.copy(removalBusy = id, removalError = null) }
        scope.launch {
            try {
                val item = withContext(Dispatchers.IO) { call(api) }
                Notifications.cancelDeviceRemoval(app, id)
                _state.update { s -> s.copy(removalBusy = null, removals = s.removals.map { if (it.id == item.id) item else it }) }
            } catch (e: CancellationException) {
                _state.update { it.copy(removalBusy = null) }
                throw e
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) unauthorized(e)
                _state.update { it.copy(removalBusy = null, removalError = deviceRemovalErrorText(app, e)) }
            }
            poll()
        }
    }

    fun openDetails(id: String) {
        detailsSeq++
        val item = _state.value.items.firstOrNull { it.id == id }
        _state.update { it.copy(detailsId = id, details = item, detailsError = null, actionError = null) }
        loadDetails()
    }

    fun closeDetails() {
        detailsSeq++
        _state.update { it.copy(detailsId = null, details = null, detailsError = null, detailsLoading = false, actionError = null) }
    }

    fun loadDetails() {
        val id = _state.value.detailsId ?: return
        // While a decision is in flight the details on screen stay as they are.
        if (_state.value.busy) return
        val api = api() ?: return
        val mine = ++detailsSeq
        _state.update { it.copy(detailsLoading = true) }
        scope.launch {
            try {
                val item = withContext(Dispatchers.IO) { api.remediation(id) }
                if (mine == detailsSeq) _state.update { it.copy(details = item, detailsLoading = false, detailsError = null) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) unauthorized(e)
                if (mine == detailsSeq) _state.update { it.copy(detailsLoading = false, detailsError = errorFor(e)) }
            }
        }
    }

    /** Onayla, with the stepsHash of [seen]: the details the person looked at and confirmed. */
    fun approve(seen: Remediation) = decide(seen.id) { it.approveRemediation(seen) }

    fun reject(id: String, reason: String?) = decide(id) { it.rejectRemediation(id, reason) }

    fun cancel(id: String) = decide(id) { it.cancelRemediation(id) }

    private fun decide(id: String, call: (Api) -> Remediation) {
        val api = api() ?: return
        if (_state.value.busy) return
        detailsSeq++
        _state.update { it.copy(busy = true, actionError = null) }
        scope.launch {
            try {
                val item = withContext(Dispatchers.IO) { call(api) }
                _state.update { if (it.detailsId == id) it.copy(details = item, busy = false) else it.copy(busy = false) }
            } catch (e: CancellationException) {
                _state.update { it.copy(busy = false) }
                throw e
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) unauthorized(e)
                _state.update { it.copy(busy = false, actionError = errorFor(e)) }
            }
            // The list and the details again (a changed stepsHash shows the current steps).
            poll()
            if (!_state.value.open) loadDetails()
        }
    }

    private fun errorFor(e: Throwable): String = remediationErrorText(app, e)

    companion object {
        const val OPEN_EVERY_MS = 5_000L
        const val BADGE_EVERY_MS = 30_000L
    }
}

/** The server's refusal of a proposal action, in words. */
fun remediationErrorText(app: android.content.Context, e: Throwable): String {
    if (e is Api.Error.Http) {
        val res = when (e.code) {
            "" -> if (e.status == 404) R.string.remediations_unsupported else 0
            "remediation_not_found" -> R.string.remediations_error_not_found
            "remediation_expired" -> R.string.remediations_error_expired
            "remediation_not_pending" -> R.string.remediations_error_not_pending
            "steps_hash_mismatch" -> R.string.remediations_error_hash
            "remediation_not_cancellable" -> R.string.remediations_error_not_cancellable
            "human_approval_required" -> R.string.remediations_error_human
            "forbidden" -> R.string.remediations_error_role
            else -> 0
        }
        if (res != 0) return app.getString(res)
    }
    return errorText(app, e)
}

/** The refusal of "Günlüğü sıfırla", in words. */
fun journalResetErrorText(app: android.content.Context, e: Throwable): String {
    if (e is Api.Error.Http) {
        val res = when (e.code) {
            "agent_update_required" -> R.string.journal_error_agent_update
            "device_offline" -> R.string.journal_error_offline
            "journal_not_corrupt" -> R.string.journal_error_not_corrupt
            "device_not_found" -> R.string.journal_error_not_found
            "human_approval_required" -> R.string.remediations_error_human
            "forbidden" -> R.string.journal_error_role
            else -> 0
        }
        if (res != 0) return app.getString(res)
        if (e.status == 422 && e.code.isNotEmpty()) return app.getString(R.string.journal_error_failed, e.code)
    }
    return errorText(app, e)
}
