package app.wecommander.mobile

import android.app.Application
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
import org.json.JSONObject

/** Alarmlar: the list, the settings, and what is being sent. */
data class AlertsState(
    val items: List<AlertItem> = emptyList(),
    val loaded: Boolean = false,
    val refreshing: Boolean = false,
    val error: String? = null,
    /** Alerts with "Onayla" being sent. */
    val acknowledging: Set<String> = emptySet(),
    val settings: AlertSettings? = null,
    val settingsError: String? = null,
    /** A settings change is being sent. */
    val saving: Boolean = false,
    /** "Ayrıntılar" open for this alert (read-only, over the list). */
    val detailsFor: AlertItem? = null,
    val details: IncidentContext? = null,
    val detailsLoading: Boolean = false,
    val detailsError: String? = null,
) {
    val openCount: Int get() = openAlertCount(items)
}

/**
 * Loads the alerts and changes the alert settings inside the app. While the app is in front it polls
 * every 30 s (the badge on Alarmlar), at once after a push; the phone's notifications come by push
 * (PushService), or from this poll when the build has no push.
 */
class AlertsModel(
    private val app: Application,
    private val scope: CoroutineScope,
    private val api: () -> Api?,
    /** A 401: sign out. */
    private val unauthorized: (Throwable) -> Unit,
) {
    private val _state = MutableStateFlow(AlertsState())
    val state: StateFlow<AlertsState> = _state.asStateFlow()
    private val feed = AlertFeed()
    private val lock = Mutex()
    private var settingsAt = 0L

    private suspend fun <T> io(block: () -> T): T = withContext(Dispatchers.IO) { block() }

    fun reset() {
        scope.launch { lock.withLock { feed.reset() } }
        settingsAt = 0L
        _state.value = AlertsState()
    }

    /** While the app is in front: every 30 s, or at once when a push arrives. */
    suspend fun runWhileOpen() {
        while (true) {
            poll()
            if (System.currentTimeMillis() - settingsAt > SETTINGS_EVERY_MS) loadSettings()
            withTimeoutOrNull(POLL_EVERY_MS) { Events.refresh.first() }
        }
    }

    fun refresh() = scope.launch {
        _state.update { it.copy(refreshing = true) }
        poll()
        loadSettings()
        _state.update { it.copy(refreshing = false) }
    }

    private suspend fun poll() {
        val api = api() ?: return
        try {
            val now = System.currentTimeMillis()
            val changes = lock.withLock {
                val result = if (!feed.loaded) {
                    // First load: everything still open, and what resolved in the last 24 hours. The
                    // first reply's observedAt (the earlier one) is the next poll's since.
                    val open = io { api.alerts("open") }
                    val recent = io { api.alerts("all", alertSince(now - ALERT_RESOLVED_KEEP_MS)) }
                    feed.apply(AlertPage(recent.items, null), now, baseline = true)
                    feed.apply(open, now, baseline = true)
                } else {
                    feed.apply(io { api.alerts("all", feed.since) }, now)
                }
                _state.update { s -> s.copy(items = feed.items(now), loaded = true, error = null) }
                result
            }
            notifyLocally(changes, now)
        } catch (e: Exception) {
            if (e is Api.Error.Unauthorized) unauthorized(e)
            else _state.update { it.copy(loaded = true, error = errorText(app, e)) }
        }
    }

    /** Without push the phone tells about changes itself while the app is open. */
    private fun notifyLocally(changes: AlertChanges, now: Long) {
        if (Push.configured) return
        val settings = _state.value.settings
        changes.opened.filter { alertNotifies(it, settings, now) }.take(5).forEach { Notifications.showAlert(app, it) }
        changes.resolved.filter { alertNotifies(it, settings, now) }.take(5).forEach { Notifications.showAlert(app, it) }
    }

    fun loadSettings() = scope.launch {
        val api = api() ?: return@launch
        try {
            val settings = io { api.alertSettings() }
            settingsAt = System.currentTimeMillis()
            _state.update { it.copy(settings = settings, settingsError = null) }
        } catch (e: Exception) {
            if (e is Api.Error.Unauthorized) unauthorized(e)
            else _state.update { it.copy(settingsError = errorText(app, e)) }
        }
    }

    // ---- Onayla ----

    fun acknowledge(item: AlertItem) {
        val api = api() ?: return
        if (item.id in _state.value.acknowledging) return
        _state.update { it.copy(acknowledging = it.acknowledging + item.id) }
        scope.launch {
            try {
                val updated = io { api.acknowledgeAlert(item.id) }
                lock.withLock {
                    updated?.let(feed::put)
                    _state.update { it.copy(items = feed.items(System.currentTimeMillis())) }
                }
                Notifications.cancelAlert(app, item.id)
            } catch (e: Exception) {
                when {
                    e is Api.Error.Unauthorized -> unauthorized(e)
                    e is Api.Error.Http && e.code == "already_resolved" -> {
                        _state.update { it.copy(error = app.getString(R.string.alerts_already_resolved)) }
                        poll()
                    }
                    else -> _state.update { it.copy(error = errorText(app, e)) }
                }
            }
            _state.update { it.copy(acknowledging = it.acknowledging - item.id) }
        }
    }

    fun clearError() = _state.update { it.copy(error = null) }

    // ---- Ayrıntılar ----

    private var detailsSeq = 0

    /** Opens the alert's details and reads them. */
    fun openDetails(item: AlertItem) {
        _state.update { it.copy(detailsFor = item, details = null, detailsError = null) }
        loadDetails()
    }

    /** Opens an alert known only by its id (a proposal's linked alert): reads it first. */
    fun openDetailsById(id: String, onFailed: (String) -> Unit) {
        val api = api() ?: return
        scope.launch {
            try {
                val item = io { api.alert(id) }
                if (item != null) openDetails(item) else onFailed(app.getString(R.string.remediations_alert_not_found))
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) unauthorized(e)
                onFailed(errorText(app, e))
            }
        }
    }

    fun closeDetails() {
        detailsSeq++
        _state.update { it.copy(detailsFor = null, details = null, detailsLoading = false, detailsError = null) }
    }

    /** Reads (again) the open alert's details; an older reply is dropped. */
    fun loadDetails() {
        val item = _state.value.detailsFor ?: return
        val api = api() ?: return
        val seq = ++detailsSeq
        _state.update { it.copy(detailsLoading = true, detailsError = null) }
        scope.launch {
            try {
                val context = io { api.alertContext(item.id) }
                if (seq == detailsSeq) _state.update { it.copy(details = context, detailsLoading = false) }
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) unauthorized(e)
                if (seq == detailsSeq) {
                    val text = if (e is Api.Error.Http && e.status == 404 && e.code.isEmpty()) app.getString(R.string.alert_details_unsupported)
                    else errorText(app, e)
                    _state.update { it.copy(detailsLoading = false, detailsError = text) }
                }
            }
        }
    }

    // ---- Alarm ayarları ----

    /** Sends one change, then reads the settings again (also after a failure). */
    private fun change(done: ((Boolean) -> Unit)? = null, call: (Api) -> Unit) {
        val api = api() ?: return
        _state.update { it.copy(saving = true, settingsError = null) }
        scope.launch {
            val ok = try {
                io { call(api) }
                true
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) unauthorized(e)
                else _state.update { it.copy(settingsError = settingsErrorText(e)) }
                false
            }
            try {
                val settings = io { api.alertSettings() }
                settingsAt = System.currentTimeMillis()
                _state.update { it.copy(settings = settings) }
            } catch (e: Exception) {
                if (e is Api.Error.Unauthorized) unauthorized(e)
            }
            _state.update { it.copy(saving = false) }
            done?.invoke(ok)
        }
    }

    fun setRule(ref: PermissionRef?, rule: String, enabled: Boolean? = null, threshold: Double? = null, samples: Int? = null) =
        change { it.putAlertRule(alertRuleBody(ref, rule, enabled, threshold, samples)) }

    fun resetRule(ref: PermissionRef?, rule: String) = change { it.putAlertRule(alertRuleResetBody(ref, rule)) }

    /** "Varsayılana dön" for every overridden rule of one device or server. */
    fun resetTarget(target: AlertTargetSettings) {
        val ref = target.ref ?: return
        val rules = target.rules.filter { it.source == "target" }.map { it.rule }
        if (rules.isEmpty()) return
        change { api -> rules.forEach { api.putAlertRule(alertRuleResetBody(ref, it)) } }
    }

    fun mute(ref: PermissionRef?, minutes: Int) = change { it.addAlertMute(alertMuteBody(ref, minutes)) }

    fun unmute(mute: AlertMute) = change { it.removeAlertMute(mute.id) }

    fun setPreferences(push: Boolean? = null, email: Boolean? = null, minSeverity: String? = null) {
        val body: JSONObject = alertPreferencesBody(push, email, minSeverity)
        change { it.putAlertPreferences(body) }
    }

    private fun settingsErrorText(e: Throwable): String =
        if (e is Api.Error.Http && (e.status == 403 || e.code == "forbidden")) app.getString(R.string.alerts_settings_admin_only)
        else if (e is Api.Error.Http && e.code == "invalid_request" && !e.serverMessage.isNullOrBlank()) e.serverMessage
        else errorText(app, e)

    private companion object {
        const val POLL_EVERY_MS = 30_000L
        const val SETTINGS_EVERY_MS = 5 * 60_000L
    }
}
