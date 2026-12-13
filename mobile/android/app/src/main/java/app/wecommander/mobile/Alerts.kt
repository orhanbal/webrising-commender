package app.wecommander.mobile

import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

// Alarmlar: the server's alerts (gateway/src/alerts-api.ts). The server watches every device and
// shared SSH server; the phone lists the events, acknowledges them, and changes the rules, mutes and
// its own notification preferences. Everything here is plain logic (unit-tested); the screen is
// AlertsScreen.kt and the loading AlertsModel.kt.

/** The rules the server knows, in the order the settings show them. */
val ALERT_RULES = listOf(
    "disk_full", "cpu_high", "memory_high", "offline", "service_failed", "container_down", "zombies", "gpu_temp_high", "cpu_temp_high",
)

/** The temperature rules (INF-14): the threshold and the alert's value are °C. */
val TEMPERATURE_ALERT_RULES = setOf("gpu_temp_high", "cpu_temp_high")

/** The temperature thresholds the server takes (°C). */
const val ALERT_MIN_TEMPERATURE_C = 30
const val ALERT_MAX_TEMPERATURE_C = 130

/** The endpoint checks' rules (P5b): the subject is the check's id, the target name its name. */
val ENDPOINT_ALERT_RULES = setOf("endpoint_down", "endpoint_slow", "tls_expiry")

/** Resolved alerts stay listed this long after they resolved. */
const val ALERT_RESOLVED_KEEP_MS = 24 * 60 * 60 * 1000L

/** The server's mute bounds (minutes): 1 minute to 30 days. */
const val ALERT_MUTE_MAX_MINUTES = 43_200

/** Sustutma choices: 1 h, 8 h, 24 h (and "Özel", any minutes within the bounds). */
val ALERT_MUTE_CHOICES = listOf(60, 480, 1_440)

data class AlertItem(
    val id: String,
    val deviceId: String?,
    val sshTargetId: String?,
    val targetName: String,
    val rule: String,
    val subject: String,
    /** "warning" or "critical". */
    val severity: String,
    /** "open", "acknowledged" or "resolved". */
    val state: String,
    val openedAt: Long,
    val acknowledgedAt: Long?,
    val acknowledgedBy: String?,
    val resolvedAt: Long?,
    val value: Double?,
    /** The server's Turkish text, used when the rule is one this app does not know. */
    val message: String,
    val updatedAt: Long,
    /** "endpoint" for an endpoint check's alert (P5b); null from older servers. */
    val targetKind: String? = null,
    /** The endpoint check an alert is about (P5b; its subject is the same id). */
    val endpointCheckId: String? = null,
) {
    /** An endpoint check's alert: [endpointId] is the check's id. */
    val isEndpoint: Boolean get() = endpointCheckId != null || targetKind == "endpoint" || rule in ENDPOINT_ALERT_RULES

    /** The check whose details a tap opens. */
    val endpointId: String get() = endpointCheckId ?: subject

    /** Open or acknowledged: still a problem. */
    val isOpen: Boolean get() = state != "resolved"
    val isCritical: Boolean get() = severity == "critical"

    /** The device or shared SSH server the alert is about. */
    val ref: PermissionRef?
        get() = when {
            deviceId != null -> PermissionRef(PermissionKind.Device, deviceId)
            sshTargetId != null -> PermissionRef(PermissionKind.Ssh, sshTargetId)
            else -> null
        }

    companion object {
        fun from(json: JSONObject): AlertItem? {
            val id = json.optNullable("id") ?: return null
            val rule = json.optNullable("rule") ?: return null
            return AlertItem(
                id = id,
                deviceId = json.optNullable("deviceId"),
                sshTargetId = json.optNullable("sshTargetId"),
                targetName = json.optString("targetName"),
                rule = rule,
                subject = json.optNullable("subject").orEmpty(),
                severity = if (json.optString("severity") == "critical") "critical" else "warning",
                state = when (json.optString("state")) {
                    "acknowledged" -> "acknowledged"
                    "resolved" -> "resolved"
                    else -> "open"
                },
                openedAt = parseTime(json.optString("openedAt")),
                acknowledgedAt = json.optNullable("acknowledgedAt")?.let(::parseTime)?.takeIf { it > 0 },
                acknowledgedBy = json.optNullable("acknowledgedBy"),
                resolvedAt = json.optNullable("resolvedAt")?.let(::parseTime)?.takeIf { it > 0 },
                value = if (json.isNull("value") || !json.has("value")) null else json.optDouble("value").takeIf { !it.isNaN() },
                message = json.optString("message"),
                updatedAt = parseTime(json.optString("updatedAt")),
                targetKind = json.optNullable("targetKind"),
                endpointCheckId = json.optNullable("endpointCheckId"),
            )
        }
    }
}

/** One GET /api/alerts reply; [observedAt] is the next poll's `since`. */
data class AlertPage(val items: List<AlertItem>, val observedAt: String?)

fun parseAlertPage(json: JSONObject): AlertPage {
    val array = json.optJSONArray("items") ?: JSONArray()
    val items = (0 until array.length()).mapNotNull { array.optJSONObject(it)?.let(AlertItem::from) }
    return AlertPage(items, json.optNullable("observedAt"))
}

/** "2026-12-12T10:00:00Z": a time as the server's `since` takes it. */
fun alertSince(ms: Long): String = java.time.Instant.ofEpochMilli(ms).toString()

fun alertListPath(state: String, since: String?, limit: Int = 500): String {
    val query = StringBuilder("/api/alerts?state=").append(if (state == "all") "all" else "open")
    since?.let { query.append("&since=").append(java.net.URLEncoder.encode(it, "UTF-8")) }
    query.append("&limit=").append(limit.coerceIn(1, 500))
    return query.toString()
}

/**
 * The list as the screen shows it: open (and acknowledged) alerts first, critical before warning,
 * newest first; then those resolved within the last 24 hours, the most recently resolved first.
 */
fun sortAlerts(items: Collection<AlertItem>, nowMs: Long): List<AlertItem> {
    val open = items.filter { it.isOpen }
        .sortedWith(compareByDescending<AlertItem> { it.isCritical }.thenByDescending { it.openedAt }.thenBy { it.id })
    val resolved = items.filter { !it.isOpen && nowMs - (it.resolvedAt ?: it.updatedAt) <= ALERT_RESOLVED_KEEP_MS }
        .sortedWith(compareByDescending<AlertItem> { it.resolvedAt ?: it.updatedAt }.thenBy { it.id })
    return open + resolved
}

fun openAlertCount(items: Collection<AlertItem>): Int = items.count { it.isOpen }

/** What one poll changed: alerts seen open for the first time, and alerts that resolved since. */
data class AlertChanges(val opened: List<AlertItem>, val resolved: List<AlertItem>)

/**
 * The alerts the app knows, kept up to date by polling `state=all&since=<observedAt>` (the server
 * repeats the last 10 s: an id seen twice is merged, the newer copy wins). Not thread-safe.
 */
class AlertFeed {
    private val byId = LinkedHashMap<String, AlertItem>()

    /** The next poll's `since` (the last reply's observedAt). */
    var since: String? = null
        private set

    val loaded: Boolean get() = since != null

    fun reset() {
        byId.clear()
        since = null
    }

    /**
     * Merges a reply. [baseline]: the first load after start or sign-in, whose alerts are not
     * "new" (no notification for what was already open).
     */
    fun apply(page: AlertPage, nowMs: Long, baseline: Boolean = false): AlertChanges {
        val opened = mutableListOf<AlertItem>()
        val resolved = mutableListOf<AlertItem>()
        for (item in page.items) {
            val before = byId[item.id]
            if (before != null && before.updatedAt > item.updatedAt) continue
            byId[item.id] = item
            if (baseline) continue
            if (before == null && item.state == "open") opened += item
            if (before != null && before.isOpen && !item.isOpen) resolved += item
        }
        page.observedAt?.let { since = it }
        prune(nowMs)
        return AlertChanges(opened, resolved)
    }

    /** One alert read on its own (after "Onayla" or from a push). */
    fun put(item: AlertItem) {
        val before = byId[item.id]
        if (before == null || before.updatedAt <= item.updatedAt) byId[item.id] = item
    }

    private fun prune(nowMs: Long) {
        byId.values.removeAll { !it.isOpen && nowMs - (it.resolvedAt ?: it.updatedAt) > ALERT_RESOLVED_KEEP_MS }
    }

    fun items(nowMs: Long): List<AlertItem> = sortAlerts(byId.values, nowMs)
}

/** The texts of a rule's line; templates are Android format strings (one %1$s). */
data class AlertTexts(
    val diskFull: String,
    val cpuHigh: String,
    val memoryHigh: String,
    val offline: String,
    val serviceFailed: String,
    val containerDown: String,
    val zombies: String,
    val restartFailed: String = "",
    /** "Uç nokta erişilemiyor: %1$s" (the check's name). */
    val endpointDown: String = "",
    /** "Uç nokta yavaş: %1$s (%2$s ms)". */
    val endpointSlow: String = "",
    /** "TLS sertifikası %1$s gün içinde bitiyor: %2$s". */
    val tlsExpiry: String = "",
    /** "TLS sertifikasının süresi doldu: %1$s". */
    val tlsExpired: String = "",
    /** "GPU sıcaklığı %1$s °C". */
    val gpuTempHigh: String = "",
    /** "İşlemci sıcaklığı %1$s °C". */
    val cpuTempHigh: String = "",
)

private fun number(value: Double, locale: Locale): String =
    if (value == Math.floor(value) && !value.isInfinite()) value.toLong().toString()
    else String.format(locale, "%.0f", value)

/** "Disk %92 dolu", "Servis durdu: nginx.service", "Çevrimdışı", "Konteyner durdu: web"… */
fun alertRuleText(item: AlertItem, texts: AlertTexts, locale: Locale = Locale.getDefault()): String {
    val value = item.value
    fun fill(template: String, arg: String) = String.format(locale, template, arg)
    return when (item.rule) {
        "disk_full" -> value?.let { fill(texts.diskFull, number(it, locale)) }
        "cpu_high" -> value?.let { fill(texts.cpuHigh, number(it, locale)) }
        "memory_high" -> value?.let { fill(texts.memoryHigh, number(it, locale)) }
        "offline" -> texts.offline
        "service_failed" -> item.subject.takeIf { it.isNotEmpty() }?.let { fill(texts.serviceFailed, it) }
        "container_down" -> item.subject.takeIf { it.isNotEmpty() }?.let { fill(texts.containerDown, it) }
        "zombies" -> value?.let { fill(texts.zombies, number(it, locale)) }
        "gpu_temp_high" -> texts.gpuTempHigh.takeIf { it.isNotEmpty() }?.let { fill(it, value?.let { v -> number(Math.rint(v), locale) } ?: "?") }
        "cpu_temp_high" -> texts.cpuTempHigh.takeIf { it.isNotEmpty() }?.let { fill(it, value?.let { v -> number(Math.rint(v), locale) } ?: "?") }
        "restart_failed" -> texts.restartFailed.takeIf { it.isNotEmpty() }
        "endpoint_down" -> texts.endpointDown.takeIf { it.isNotEmpty() }?.let { fill(it, item.targetName) }
        "endpoint_slow" -> texts.endpointSlow.takeIf { it.isNotEmpty() }
            ?.let { String.format(locale, it, item.targetName, value?.let { v -> number(Math.rint(v), locale) } ?: "?") }
        "tls_expiry" -> if (value != null && value <= 0) {
            texts.tlsExpired.takeIf { it.isNotEmpty() }?.let { fill(it, item.targetName) }
        } else {
            texts.tlsExpiry.takeIf { it.isNotEmpty() }
                ?.let { String.format(locale, it, value?.let { v -> number(Math.rint(v), locale) } ?: "?", item.targetName) }
        }
        else -> null
    } ?: item.message.replaceFirstChar { it.titlecase(locale) }.ifEmpty { item.rule.replace('_', ' ') }
}

/** Where a tap on the alert goes. */
enum class AlertDestination { Monitor, Services, Containers, Endpoint }

fun alertDestination(rule: String): AlertDestination = when (rule) {
    "service_failed" -> AlertDestination.Services
    "container_down" -> AlertDestination.Containers
    in ENDPOINT_ALERT_RULES -> AlertDestination.Endpoint
    else -> AlertDestination.Monitor
}

/** Where a tap goes (an endpoint alert from a newer server may carry a rule this app does not know). */
fun alertDestination(item: AlertItem): AlertDestination =
    if (item.isEndpoint) AlertDestination.Endpoint else alertDestination(item.rule)

// ---- Alarm ayarları (GET /api/alert-settings) ----

data class AlertRuleView(
    val rule: String,
    val severity: String,
    /** "percent", "count" or "state" (no threshold). */
    val kind: String,
    val enabled: Boolean,
    val threshold: Double?,
    val clearBelow: Double?,
    val samples: Int?,
    /** "default", "workspace" or "target" (a per-device override). */
    val source: String,
) {
    /** A temperature rule: by name, or by the kind a newer server sends. */
    val isTemperature: Boolean get() = rule in TEMPERATURE_ALERT_RULES || kind == "celsius" || kind == "temperature" || kind == "temp"

    val hasThreshold: Boolean get() = kind != "state" || isTemperature

    /** The most samples the server accepts for this rule. */
    val maxSamples: Int get() = when (rule) {
        "disk_full", "cpu_high", "memory_high", "offline", "gpu_temp_high", "cpu_temp_high" -> 60
        "endpoint_down", "endpoint_slow" -> 10
        else -> 1
    }

    /** The threshold's bounds: a percentage, °C, or a count. */
    val thresholdRange: IntRange get() = when {
        isTemperature -> ALERT_MIN_TEMPERATURE_C..ALERT_MAX_TEMPERATURE_C
        kind == "percent" -> 1..100
        else -> 1..100_000
    }

    companion object {
        fun from(json: JSONObject): AlertRuleView? {
            val rule = json.optNullable("rule") ?: return null
            fun num(key: String) = if (json.isNull(key) || !json.has(key)) null else json.optDouble(key).takeIf { !it.isNaN() }
            return AlertRuleView(
                rule = rule,
                severity = if (json.optString("severity") == "critical") "critical" else "warning",
                kind = json.optString("kind", "state"),
                enabled = json.optBoolean("enabled", true),
                threshold = num("threshold"),
                clearBelow = num("clearBelow"),
                samples = num("samples")?.toInt(),
                source = json.optString("source", "default"),
            )
        }
    }
}

data class AlertTargetSettings(
    /** "agent" or "ssh". */
    val kind: String,
    val deviceId: String?,
    val sshTargetId: String?,
    val name: String,
    val rules: List<AlertRuleView>,
    val mutedUntil: Long?,
) {
    val ref: PermissionRef?
        get() = when {
            deviceId != null -> PermissionRef(PermissionKind.Device, deviceId)
            sshTargetId != null -> PermissionRef(PermissionKind.Ssh, sshTargetId)
            else -> null
        }

    /** Any rule of this target differs from the workspace's ("Varsayılana dön" applies). */
    val hasOverrides: Boolean get() = rules.any { it.source == "target" }
}

data class AlertMute(
    val id: String,
    val deviceId: String?,
    val sshTargetId: String?,
    val targetName: String,
    val until: Long,
    val createdBy: String?,
    /** One endpoint check (Uç noktalar); targetName is the check's name. */
    val endpointCheckId: String? = null,
) {
    /** The whole workspace. */
    val isWorkspace: Boolean get() = deviceId == null && sshTargetId == null && endpointCheckId == null

    /** An endpoint check's mute. */
    val isEndpoint: Boolean get() = endpointCheckId != null
}

data class AlertPreferences(val push: Boolean = true, val email: Boolean = false, val minSeverity: String = "warning")

data class AlertSettings(
    val rules: List<AlertRuleView>,
    val targets: List<AlertTargetSettings>,
    val mutes: List<AlertMute>,
    val workspaceMutedUntil: Long?,
    val preferences: AlertPreferences,
    /** Admin or owner: rules and mutes can be changed. Viewers read them. */
    val canEdit: Boolean,
)

private fun JSONObject.objects(key: String): List<JSONObject> {
    val array = optJSONArray(key) ?: return emptyList()
    return (0 until array.length()).mapNotNull { array.optJSONObject(it) }
}

private fun JSONObject.timeOrNull(key: String): Long? = optNullable(key)?.let(::parseTime)?.takeIf { it > 0 }

fun parseAlertSettings(json: JSONObject): AlertSettings {
    val prefs = json.optJSONObject("preferences") ?: JSONObject()
    return AlertSettings(
        rules = json.objects("rules").mapNotNull(AlertRuleView::from),
        targets = json.objects("targets").map { t ->
            AlertTargetSettings(
                kind = t.optString("kind", "agent"),
                deviceId = t.optNullable("deviceId"),
                sshTargetId = t.optNullable("sshTargetId"),
                name = t.optString("name"),
                rules = t.objects("rules").mapNotNull(AlertRuleView::from),
                mutedUntil = t.timeOrNull("mutedUntil"),
            )
        },
        mutes = json.objects("mutes").mapNotNull { m ->
            val id = m.optNullable("id") ?: return@mapNotNull null
            AlertMute(
                id = id, deviceId = m.optNullable("deviceId"), sshTargetId = m.optNullable("sshTargetId"),
                targetName = m.optString("targetName"), until = m.timeOrNull("until") ?: 0L, createdBy = m.optNullable("createdBy"),
                endpointCheckId = m.optNullable("endpointCheckId"),
            )
        },
        workspaceMutedUntil = json.timeOrNull("workspaceMutedUntil"),
        preferences = AlertPreferences(
            push = prefs.optBoolean("push", true),
            email = prefs.optBoolean("email", false),
            minSeverity = if (prefs.optString("minSeverity") == "critical") "critical" else "warning",
        ),
        canEdit = json.optBoolean("canEdit", false),
    )
}

/** The alert's device, server or endpoint check is muted now (or the whole workspace is). */
fun alertMuted(item: AlertItem, settings: AlertSettings?, nowMs: Long): Boolean {
    if (settings == null) return false
    if ((settings.workspaceMutedUntil ?: 0L) > nowMs) return true
    val target = settings.targets.firstOrNull {
        (item.deviceId != null && it.deviceId.equals(item.deviceId, ignoreCase = true)) ||
            (item.sshTargetId != null && it.sshTargetId == item.sshTargetId)
    }
    if ((target?.mutedUntil ?: 0L) > nowMs) return true
    return settings.mutes.any {
        it.until > nowMs && ((item.deviceId != null && it.deviceId.equals(item.deviceId, ignoreCase = true)) ||
            (item.sshTargetId != null && it.sshTargetId == item.sshTargetId) ||
            (item.endpointCheckId != null && it.endpointCheckId.equals(item.endpointCheckId, ignoreCase = true)))
    }
}

/**
 * Whether the phone itself shows a notification for this change (only when the server cannot push:
 * a build without Firebase). Follows "my preferences": phone notifications on, the minimum severity,
 * and no notification while the device or the workspace is muted.
 */
fun alertNotifies(item: AlertItem, settings: AlertSettings?, nowMs: Long): Boolean {
    val prefs = settings?.preferences ?: AlertPreferences()
    if (!prefs.push) return false
    if (prefs.minSeverity == "critical" && !item.isCritical) return false
    return !alertMuted(item, settings, nowMs)
}

// ---- request bodies ----

private fun JSONObject.scope(ref: PermissionRef?): JSONObject {
    when (ref?.kind) {
        PermissionKind.Device -> put("deviceId", ref.id.lowercase())
        PermissionKind.Ssh -> put("sshTargetId", ref.id)
        null -> {}
    }
    return this
}

/**
 * PUT /api/alert-settings/rules: one rule of the workspace ([ref] null) or of one device or server.
 * Only the fields given are sent; the server keeps the others.
 */
fun alertRuleBody(ref: PermissionRef?, rule: String, enabled: Boolean? = null, threshold: Double? = null, samples: Int? = null): JSONObject {
    val body = JSONObject().scope(ref).put("rule", rule)
    enabled?.let { body.put("enabled", it) }
    threshold?.let { body.put("threshold", if (it == Math.floor(it)) it.toLong() else it) }
    samples?.let { body.put("samples", it) }
    return body
}

/** "Varsayılana dön": the rule inherits again (from the workspace, then the defaults). */
fun alertRuleResetBody(ref: PermissionRef?, rule: String): JSONObject =
    JSONObject().scope(ref).put("rule", rule).put("reset", true)

/** POST /api/alert-settings/mutes: a device or server ([ref]) or the whole workspace (null). */
fun alertMuteBody(ref: PermissionRef?, minutes: Int): JSONObject =
    JSONObject().scope(ref).put("minutes", minutes.coerceIn(1, ALERT_MUTE_MAX_MINUTES))

/**
 * POST /api/alert-settings/mutes for one endpoint check: it keeps running and its alerts still open;
 * only push and e-mail stay quiet until then.
 */
fun endpointMuteBody(checkId: String, minutes: Int): JSONObject =
    JSONObject().put("endpointCheckId", checkId.lowercase()).put("minutes", minutes.coerceIn(1, ALERT_MUTE_MAX_MINUTES))

/** PUT /api/alert-settings/preferences: only the fields given. */
fun alertPreferencesBody(push: Boolean? = null, email: Boolean? = null, minSeverity: String? = null): JSONObject {
    val body = JSONObject()
    push?.let { body.put("push", it) }
    email?.let { body.put("email", it) }
    minSeverity?.let { body.put("minSeverity", if (it == "critical") "critical" else "warning") }
    return body
}

/** "Özel" mute: hours typed by the person, as minutes the server accepts; null when not valid. */
fun customMuteMinutes(hoursText: String): Int? {
    val hours = hoursText.trim().replace(',', '.').toDoubleOrNull() ?: return null
    if (hours.isNaN() || hours <= 0) return null
    val minutes = Math.round(hours * 60).toInt()
    return minutes.takeIf { it in 1..ALERT_MUTE_MAX_MINUTES }
}

/** A threshold typed in the settings; null when not a whole number within the rule's bounds. */
fun parseThreshold(text: String, rule: AlertRuleView): Int? =
    text.trim().removePrefix("%").removeSuffix("%").trim().toIntOrNull()?.takeIf { it in rule.thresholdRange }

/** Samples typed in the settings; null when outside 1…the rule's maximum. */
fun parseSamples(text: String, rule: AlertRuleView): Int? =
    text.trim().toIntOrNull()?.takeIf { it in 1..rule.maxSamples }
