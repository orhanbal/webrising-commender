package app.wecommander.mobile

import android.app.Application
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Uç noktalar: the list, one check's details, and the editor. */
data class EndpointsState(
    val checks: List<EndpointCheck> = emptyList(),
    val loaded: Boolean = false,
    val refreshing: Boolean = false,
    val error: String? = null,
    /** A short line after an action ("… duraklatıldı"). */
    val message: String? = null,
    /** Checks with a pause/resume or delete being sent. */
    val busy: Set<String> = emptySet(),
    /** The details of this check are open (over the list). */
    val detailsId: String? = null,
    val results: List<EndpointResult> = emptyList(),
    val resultsHours: Int = 24,
    val resultsLoading: Boolean = false,
    val resultsError: String? = null,
    /** "Şimdi dene" is running / its answer. */
    val running: Boolean = false,
    val runResult: EndpointResult? = null,
    /** The editor is open with this draft ([editingId] null: a new check). */
    val editing: EndpointDraft? = null,
    val editingId: String? = null,
    val saving: Boolean = false,
    val editError: String? = null,
    /** The editor's "Dene". */
    val testing: Boolean = false,
    val testResult: EndpointResult? = null,
    val testError: String? = null,
) {
    val details: EndpointCheck? get() = detailsId?.let { id -> checks.firstOrNull { it.id.equals(id, ignoreCase = true) } }

    /** Something is open over the list (back closes it). */
    val subScreen: Boolean get() = editing != null || detailsId != null
}

/**
 * Loads the endpoint checks and changes them inside the app. While the list is shown it is read every
 * 30 s (like Alarmlar); owner and admin add, edit, pause, delete and run checks (the server answers
 * 403 to anyone else).
 */
class EndpointsModel(
    private val app: Application,
    private val scope: CoroutineScope,
    private val api: () -> Api?,
    /** A 401: sign out. */
    private val unauthorized: (Throwable) -> Unit,
) {
    private val _state = MutableStateFlow(EndpointsState())
    val state: StateFlow<EndpointsState> = _state.asStateFlow()
    private var resultsSeq = 0
    private var testSeq = 0

    private suspend fun <T> io(block: () -> T): T = withContext(Dispatchers.IO) { block() }

    fun reset() {
        resultsSeq++
        testSeq++
        _state.value = EndpointsState()
    }

    /** While the list is on screen: every 30 s. */
    suspend fun runWhileShown() {
        while (true) {
            load()
            delay(POLL_EVERY_MS)
        }
    }

    fun refresh() = scope.launch {
        _state.update { it.copy(refreshing = true) }
        load()
        if (_state.value.detailsId != null) loadResultsNow()
        _state.update { it.copy(refreshing = false) }
    }

    private suspend fun load() {
        val api = api() ?: return
        try {
            val checks = io { api.endpointChecks() }
            _state.update { it.copy(checks = checks, loaded = true, error = null) }
        } catch (e: Exception) {
            if (e is Api.Error.Unauthorized) unauthorized(e)
            else _state.update { it.copy(loaded = true, error = text(e)) }
        }
    }

    fun clearMessage() = _state.update { it.copy(message = null, error = if (it.checks.isEmpty()) it.error else null) }

    // ---- details ----

    /** Opens one check's details (also from an endpoint alert: the list is read first when needed). */
    fun openDetails(id: String) {
        _state.update { it.copy(detailsId = id, results = emptyList(), resultsError = null, runResult = null, resultsHours = 24) }
        scope.launch {
            if (_state.value.checks.none { it.id.equals(id, ignoreCase = true) }) load()
            loadResultsNow()
        }
    }

    fun closeDetails() {
        resultsSeq++
        _state.update { it.copy(detailsId = null, results = emptyList(), resultsLoading = false, resultsError = null, runResult = null) }
    }

    fun setResultsHours(hours: Int) {
        _state.update { it.copy(resultsHours = hours.coerceIn(1, ENDPOINT_MAX_RESULT_HOURS)) }
        scope.launch { loadResultsNow() }
    }

    fun loadResults() = scope.launch { loadResultsNow() }

    private suspend fun loadResultsNow() {
        val id = _state.value.detailsId ?: return
        val api = api() ?: return
        val seq = ++resultsSeq
        _state.update { it.copy(resultsLoading = true, resultsError = null) }
        try {
            val results = io { api.endpointResults(id, _state.value.resultsHours) }
            if (seq == resultsSeq) _state.update { it.copy(results = results, resultsLoading = false) }
        } catch (e: Exception) {
            if (e is Api.Error.Unauthorized) unauthorized(e)
            if (seq == resultsSeq) _state.update { it.copy(resultsLoading = false, resultsError = text(e)) }
        }
    }

    /** "Şimdi dene": runs the open check now, shows the answer and reads the list and results again. */
    fun runNow() {
        val id = _state.value.detailsId ?: return
        val api = api() ?: return
        if (_state.value.running) return
        _state.update { it.copy(running = true, runResult = null, resultsError = null) }
        scope.launch {
            try {
                val result = io { api.runEndpointCheck(id) }
                _state.update { it.copy(runResult = result) }
                load()
                loadResultsNow()
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) unauthorized(e)
                else _state.update { it.copy(resultsError = text(e)) }
            }
            _state.update { it.copy(running = false) }
        }
    }

    // ---- pause / resume, delete ----

    fun setEnabled(check: EndpointCheck, enabled: Boolean) {
        val api = api() ?: return
        if (check.id in _state.value.busy) return
        _state.update { it.copy(busy = it.busy + check.id) }
        scope.launch {
            try {
                io { api.updateEndpointCheck(check.id, endpointEnabledBody(enabled)) }
                _state.update {
                    it.copy(
                        message = app.getString(if (enabled) R.string.endpoints_resumed else R.string.endpoints_paused_done, check.name),
                    )
                }
                load()
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) unauthorized(e)
                else _state.update { it.copy(message = text(e)) }
            }
            _state.update { it.copy(busy = it.busy - check.id) }
        }
    }

    // ---- mute / unmute (alert-settings mutes with endpointCheckId) ----

    /** Sessize al: the check keeps running and its alerts open; no push or e-mail until then. */
    fun mute(check: EndpointCheck, minutes: Int) = muteChange(check) {
        it.addAlertMute(endpointMuteBody(check.id, minutes))
        app.getString(R.string.endpoints_muted_done, check.name)
    }

    /** Sessizliği kaldır. */
    fun unmute(check: EndpointCheck) {
        val muteId = check.muteId ?: return
        muteChange(check) {
            it.removeAlertMute(muteId)
            app.getString(R.string.endpoints_unmuted_done, check.name)
        }
    }

    private fun muteChange(check: EndpointCheck, send: (Api) -> String) {
        val api = api() ?: return
        if (check.id in _state.value.busy) return
        _state.update { it.copy(busy = it.busy + check.id) }
        scope.launch {
            try {
                val done = io { send(api) }
                _state.update { it.copy(message = done) }
                load()
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) unauthorized(e)
                else _state.update { it.copy(message = text(e)) }
            }
            _state.update { it.copy(busy = it.busy - check.id) }
        }
    }

    fun delete(check: EndpointCheck) {
        val api = api() ?: return
        if (check.id in _state.value.busy) return
        _state.update { it.copy(busy = it.busy + check.id) }
        scope.launch {
            try {
                io { api.deleteEndpointCheck(check.id) }
                if (_state.value.detailsId.equals(check.id, ignoreCase = true)) closeDetails()
                _state.update { s -> s.copy(checks = s.checks.filter { it.id != check.id }, message = app.getString(R.string.endpoints_deleted, check.name)) }
                load()
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) unauthorized(e)
                else _state.update { it.copy(message = text(e)) }
            }
            _state.update { it.copy(busy = it.busy - check.id) }
        }
    }

    // ---- editor ----

    fun startEdit(check: EndpointCheck?) {
        testSeq++
        _state.update {
            it.copy(
                editing = check?.let(EndpointDraft::from) ?: EndpointDraft(), editingId = check?.id,
                editError = null, testResult = null, testError = null, testing = false, saving = false,
            )
        }
    }

    fun updateDraft(draft: EndpointDraft) = _state.update { it.copy(editing = draft, editError = null) }

    fun cancelEdit() {
        testSeq++
        _state.update { it.copy(editing = null, editingId = null, editError = null, testResult = null, testError = null, testing = false) }
    }

    /** "Dene": the unsaved check once (POST …/test); nothing is stored. */
    fun test() {
        val draft = _state.value.editing ?: return
        val api = api() ?: return
        val seq = ++testSeq
        _state.update { it.copy(testing = true, testResult = null, testError = null) }
        scope.launch {
            try {
                val result = io { api.testEndpointCheck(draft) }
                if (seq == testSeq) _state.update { it.copy(testing = false, testResult = result) }
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) unauthorized(e)
                if (seq == testSeq) _state.update { it.copy(testing = false, testError = text(e)) }
            }
        }
    }

    fun save() {
        val s = _state.value
        val draft = s.editing ?: return
        val api = api() ?: return
        if (s.saving || draft.validate() != null) return
        val id = s.editingId
        _state.update { it.copy(saving = true, editError = null) }
        scope.launch {
            try {
                if (id == null) io { api.createEndpointCheck(draft) } else io { api.updateEndpointCheck(id, draft.toJson()) }
                testSeq++
                _state.update {
                    it.copy(
                        editing = null, editingId = null, saving = false, testResult = null, testError = null,
                        message = app.getString(if (id == null) R.string.endpoints_added else R.string.endpoints_saved, draft.name.trim()),
                    )
                }
                load()
                if (id != null && _state.value.detailsId != null) loadResultsNow()
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) unauthorized(e)
                _state.update { it.copy(saving = false, editError = text(e)) }
            }
        }
    }

    /** Back inside Uç noktalar: the editor first, then the details. False when nothing was open. */
    fun back(): Boolean = when {
        _state.value.editing != null -> { cancelEdit(); true }
        _state.value.detailsId != null -> { closeDetails(); true }
        else -> false
    }

    private fun text(e: Throwable): String {
        if (e !is Api.Error.Http) return errorText(app, e)
        return when (endpointErrorKind(e.status, e.code)) {
            EndpointErrorKind.ReadOnly -> app.getString(R.string.endpoints_read_only)
            EndpointErrorKind.Unsupported -> app.getString(R.string.endpoints_unsupported)
            EndpointErrorKind.Limit -> app.getString(R.string.endpoints_limit, ENDPOINT_MAX_CHECKS.toString())
            EndpointErrorKind.NotPublic -> app.getString(R.string.endpoints_not_public)
            EndpointErrorKind.AgentUpdate -> app.getString(R.string.endpoints_agent_update)
            EndpointErrorKind.Invalid -> e.field?.let { app.getString(R.string.endpoints_invalid_field, it) }
                ?: e.serverMessage ?: app.getString(R.string.endpoints_invalid)
            EndpointErrorKind.Other -> errorText(app, e)
        }
    }

    private companion object {
        const val POLL_EVERY_MS = 30_000L
    }
}
