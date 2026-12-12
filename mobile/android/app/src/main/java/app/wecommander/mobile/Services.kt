package app.wecommander.mobile

import org.json.JSONObject
import java.net.URLEncoder
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * Servisler: the services of one agent device (GET /api/devices/{id}/services): systemd units on
 * Linux, Service Control Manager services on Windows (bare names like "Spooler", start types
 * enabled = automatic / manual / disabled / static, privilege "admin"), their logs (…/services/logs:
 * the journal, or the Windows Event Log) and start/stop/restart/enable/disable (POST …/services/action).
 * The models, the parsing (tolerant of missing fields), the filter and sort, the badges, which
 * actions a row allows, the request building, the duration text and the log line formatting.
 * Errors map as Konteynerler ([containerError]). Plain Kotlin (no Android types), covered by JVM unit tests.
 */

data class ServiceUnit(
    /** The full unit name ("nginx.service"); actions and logs send it as is. */
    val unit: String,
    val description: String,
    val loadState: String,
    val activeState: String,
    val subState: String,
    val unitFileState: String,
    val mainPid: Long?,
    val memoryBytes: Long?,
    /** Unix seconds of the last state change, or null. */
    val since: Long?,
    val restarts: Int?,
    val protected: Boolean,
) {
    /** The name shown: without the ".service" suffix (a Windows service name stays as it is). */
    val label: String get() = unit.removeSuffix(".service").ifBlank { unit }

    val status: ServiceStatus get() = serviceStatus(activeState, subState)

    companion object {
        /** null when the row has no unit name (nothing could be done with it). */
        fun from(json: JSONObject): ServiceUnit? {
            val unit = json.optNullable("unit")?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            return ServiceUnit(
                unit = unit,
                description = json.optNullable("description")?.trim().orEmpty(),
                loadState = json.optNullable("loadState")?.trim()?.lowercase().orEmpty(),
                activeState = json.optNullable("activeState")?.trim()?.lowercase().orEmpty(),
                subState = json.optNullable("subState")?.trim()?.lowercase().orEmpty(),
                unitFileState = json.optNullable("unitFileState")?.trim()?.lowercase().orEmpty(),
                mainPid = json.optLongOrNull("mainPid")?.takeIf { it > 0 },
                memoryBytes = json.optLongOrNull("memoryBytes")?.takeIf { it >= 0 },
                since = json.optLongOrNull("since")?.takeIf { it > 0 },
                restarts = json.optLongOrNull("restarts")?.takeIf { it >= 0 }?.toInt(),
                protected = json.optBooleanOrNull("protected") ?: false,
            )
        }
    }
}

data class ServiceSummary(val total: Int = 0, val running: Int = 0, val failed: Int = 0)

data class ServiceList(
    /** "root", "sudo", "admin" (Windows), or "" when the agent cannot change services. */
    val privilege: String,
    val items: List<ServiceUnit>,
    val summary: ServiceSummary,
    val truncated: Boolean,
    val observedAt: String?,
) {
    val canChange: Boolean get() = privilege.isNotBlank()

    /**
     * A Windows device's answer: only a Windows agent says "admin". Names alone cannot tell (a Mac's
     * launchd labels have no ".service" either); the device's platform says the rest.
     */
    val isWindows: Boolean get() = privilege == "admin"

    /** A Mac's answer: launchd lists Apple's own daemons (com.apple.*). */
    val isMacos: Boolean get() = items.any { it.unit.startsWith("com.apple.", ignoreCase = true) }
}

/** A launchd label ("org.nginx.nginx"): dotted, not a systemd unit. */
fun isLaunchdLabel(unit: String): Boolean = !unit.trim().endsWith(".service", ignoreCase = true) && '.' in unit

/**
 * A Windows service name ("Spooler"), not a systemd unit or a launchd label: no ".service" and no
 * dots. Only a fallback for when the device's platform is unknown.
 */
fun isWindowsServiceName(unit: String): Boolean = !unit.trim().endsWith(".service", ignoreCase = true) && !isLaunchdLabel(unit)

/** The device's platform names Windows ("windows", "win32"). */
fun isWindowsPlatform(platform: String?): Boolean = platform?.trim()?.lowercase()?.startsWith("win") == true

/** The device's platform names a Mac ("macos", "darwin"). */
fun isMacosPlatform(platform: String?): Boolean =
    platform?.trim()?.lowercase()?.let { it.startsWith("mac") || it == "darwin" || it == "osx" } == true

/** Where a service's logs come from: the systemd journal, the Windows Event Log or the macOS unified log. */
enum class ServiceLogSource { Journal, EventLog, UnifiedLog }

/**
 * The log source the gateway reads for a service: by the device's platform when known, else by the
 * name (".service": journal, a dotted label: unified log, a bare name: Event Log).
 */
fun serviceLogSource(unit: String, platform: String? = null): ServiceLogSource = when {
    isMacosPlatform(platform) -> ServiceLogSource.UnifiedLog
    isWindowsPlatform(platform) -> ServiceLogSource.EventLog
    platform?.trim()?.lowercase() == "linux" || unit.trim().endsWith(".service", ignoreCase = true) -> ServiceLogSource.Journal
    isLaunchdLabel(unit) -> ServiceLogSource.UnifiedLog
    else -> ServiceLogSource.EventLog
}

fun parseServiceList(json: JSONObject): ServiceList {
    val array = json.optJSONArray("items")
    val items = if (array == null) emptyList() else (0 until array.length()).mapNotNull { i ->
        array.optJSONObject(i)?.let { runCatching { ServiceUnit.from(it) }.getOrNull() }
    }
    val s = json.optJSONObject("summary")
    val summary = ServiceSummary(
        total = s?.optLongOrNull("total")?.toInt() ?: items.size,
        running = s?.optLongOrNull("running")?.toInt() ?: items.count { it.status == ServiceStatus.Running },
        failed = s?.optLongOrNull("failed")?.toInt() ?: items.count { it.status == ServiceStatus.Failed },
    )
    return ServiceList(
        privilege = json.optNullable("privilege")?.trim()?.lowercase().orEmpty(),
        items = items,
        summary = summary,
        truncated = json.optBooleanOrNull("truncated") ?: false,
        observedAt = json.optNullable("observedAt"),
    )
}

// ---- badges ----

/** The state badge: Çalışıyor, Etkin, Hatalı, Geçişte, Durmuş, Duraklatıldı (a paused Windows service; or Bilinmiyor). */
enum class ServiceStatus { Running, Active, Failed, Transition, Stopped, Paused, Unknown }

fun serviceStatus(activeState: String, subState: String): ServiceStatus = when (activeState.trim().lowercase()) {
    "active" -> if (subState.trim().lowercase() == "running") ServiceStatus.Running else ServiceStatus.Active
    "failed" -> ServiceStatus.Failed
    "activating", "deactivating", "reloading", "refreshing" -> ServiceStatus.Transition
    "inactive" -> if (subState.trim().lowercase() == "paused") ServiceStatus.Paused else ServiceStatus.Stopped
    else -> ServiceStatus.Unknown
}

/**
 * The boot badge: Açılışta başlar, Açılışta başlamaz, Maskeli, Elle başlatılır (a Windows service started by hand);
 * nothing for static and the rest. On Windows enabled reads "Otomatik başlar", disabled "Devre dışı".
 */
enum class ServiceBoot { Enabled, Disabled, Masked, Manual }

fun serviceBoot(unitFileState: String, windows: Boolean = false): ServiceBoot? = when (unitFileState.trim().lowercase()) {
    "enabled" -> ServiceBoot.Enabled
    "disabled" -> ServiceBoot.Disabled
    "manual" -> ServiceBoot.Manual
    "masked", "masked-runtime" -> if (windows) null else ServiceBoot.Masked
    else -> null
}

// ---- filter and sort ----

enum class ServiceFilter { All, Running, Failed, Stopped }

fun serviceMatchesFilter(unit: ServiceUnit, filter: ServiceFilter): Boolean = when (filter) {
    ServiceFilter.All -> true
    ServiceFilter.Running -> unit.status == ServiceStatus.Running
    ServiceFilter.Failed -> unit.status == ServiceStatus.Failed
    ServiceFilter.Stopped -> unit.activeState == "inactive"
}

/** Unit or description contains [query], ignoring case; blank matches every row. */
fun serviceMatchesQuery(unit: ServiceUnit, query: String): Boolean {
    val q = query.trim()
    if (q.isEmpty()) return true
    return unit.unit.contains(q, ignoreCase = true) || unit.description.contains(q, ignoreCase = true)
}

/** The query names this unit exactly ("nginx" or "nginx.service"). */
fun serviceMatchesExactly(unit: ServiceUnit, query: String): Boolean {
    val q = query.trim()
    return q.isNotEmpty() && (unit.unit.equals(q, ignoreCase = true) || unit.label.equals(q, ignoreCase = true))
}

/** Failed first, then running, then the rest. */
fun serviceRank(unit: ServiceUnit): Int = when (unit.status) {
    ServiceStatus.Failed -> 0
    ServiceStatus.Running -> 1
    else -> 2
}

fun sortServices(items: List<ServiceUnit>): List<ServiceUnit> =
    items.sortedWith(compareBy<ServiceUnit> { serviceRank(it) }.thenBy(String.CASE_INSENSITIVE_ORDER) { it.unit })

/** The rows shown: filtered, searched and sorted; "not-found" units only when the search names them exactly. */
fun visibleServices(items: List<ServiceUnit>, filter: ServiceFilter, query: String): List<ServiceUnit> =
    sortServices(
        items.filter { unit ->
            serviceMatchesFilter(unit, filter) && serviceMatchesQuery(unit, query) &&
                (unit.loadState != "not-found" || serviceMatchesExactly(unit, query))
        },
    )

// ---- details ----

/** "5 dk", "3 sa"; each template has one %d. */
data class DurationTexts(val seconds: String, val minutes: String, val hours: String, val days: String)

fun formatDuration(seconds: Long, texts: DurationTexts): String {
    val s = seconds.coerceAtLeast(0)
    return when {
        s < 60 -> texts.seconds.replace("%d", s.toString())
        s < 3_600 -> texts.minutes.replace("%d", (s / 60).toString())
        s < 86_400 -> texts.hours.replace("%d", (s / 3_600).toString())
        else -> texts.days.replace("%d", (s / 86_400).toString())
    }
}

/** One part of a row's detail line; the screen words it. */
sealed class ServiceDetail {
    data class Pid(val pid: Long) : ServiceDetail()
    data class Memory(val text: String) : ServiceDetail()

    /** "<duration> önce başladı" when [started], else "<duration> önce değişti". */
    data class Since(val duration: String, val started: Boolean) : ServiceDetail()
    data class Restarts(val count: Int) : ServiceDetail()
}

fun serviceDetails(
    unit: ServiceUnit,
    nowMs: Long,
    texts: DurationTexts,
    locale: Locale = Locale.getDefault(),
): List<ServiceDetail> = listOfNotNull(
    unit.mainPid?.takeIf { it > 0 }?.let { ServiceDetail.Pid(it) },
    unit.memoryBytes?.let { ServiceDetail.Memory(formatBytes(it, locale)) },
    unit.since?.let {
        ServiceDetail.Since(formatDuration(nowMs / 1000 - it, texts), started = unit.activeState == "active")
    },
    unit.restarts?.takeIf { it > 0 }?.let { ServiceDetail.Restarts(it) },
)

// ---- actions ----

enum class ServiceAction(val wire: String) {
    Start("start"),
    Stop("stop"),
    Restart("restart"),
    Enable("enable"),
    Disable("disable"),
}

/**
 * Admin, an agent that may change services and an unprotected unit: Durdur and Yeniden başlat
 * when active, Başlat when inactive, paused or failed; Açılışta başlatma when enabled, Açılışta başlat when disabled,
 * both when a Windows service starts by hand (manual).
 */
fun serviceActions(unit: ServiceUnit, isAdmin: Boolean, privilege: String): List<ServiceAction> {
    if (!isAdmin || privilege.isBlank() || unit.protected) return emptyList()
    val run = when (unit.status) {
        ServiceStatus.Running, ServiceStatus.Active -> listOf(ServiceAction.Stop, ServiceAction.Restart)
        ServiceStatus.Stopped, ServiceStatus.Paused, ServiceStatus.Failed -> listOf(ServiceAction.Start)
        else -> emptyList()
    }
    val boot = when (serviceBoot(unit.unitFileState)) {
        ServiceBoot.Enabled -> listOf(ServiceAction.Disable)
        ServiceBoot.Disabled -> listOf(ServiceAction.Enable)
        ServiceBoot.Manual -> listOf(ServiceAction.Enable, ServiceAction.Disable)
        else -> emptyList()
    }
    return run + boot
}

fun serviceActionBody(unit: ServiceUnit, action: ServiceAction): JSONObject = JSONObject()
    .put("unit", unit.unit)
    .put("action", action.wire)

data class ServiceActionResult(val activeState: String?, val subState: String?, val unitFileState: String?)

fun parseServiceActionResult(json: JSONObject): ServiceActionResult {
    val d = json.optJSONObject("data") ?: json
    return ServiceActionResult(
        activeState = d.optNullable("activeState")?.trim()?.lowercase(),
        subState = d.optNullable("subState")?.trim()?.lowercase(),
        unitFileState = d.optNullable("unitFileState")?.trim()?.lowercase(),
    )
}

/** What "<unit>: <state>" names after an action: the boot state for enable/disable, else the run state. */
sealed class ServiceOutcome {
    data class Run(val status: ServiceStatus) : ServiceOutcome()
    data class Boot(val boot: ServiceBoot) : ServiceOutcome()
}

fun serviceOutcome(action: ServiceAction, result: ServiceActionResult?): ServiceOutcome = when (action) {
    ServiceAction.Enable, ServiceAction.Disable -> ServiceOutcome.Boot(
        result?.unitFileState?.let(::serviceBoot)
            ?: if (action == ServiceAction.Enable) ServiceBoot.Enabled else ServiceBoot.Disabled,
    )
    else -> ServiceOutcome.Run(
        result?.activeState?.let { serviceStatus(it, result.subState.orEmpty()) }?.takeIf { it != ServiceStatus.Unknown }
            ?: if (action == ServiceAction.Stop) ServiceStatus.Stopped else ServiceStatus.Running,
    )
}

// ---- logs ----

/** Son 15 dk / 1 saat / 24 saat / 7 gün. */
val ServiceLogWindows = listOf(15, 60, 1440, 10080)
const val DEFAULT_SERVICE_LOG_MINUTES = 60
const val SERVICE_LOG_LIMIT = 200

/** Tümü / Hata / Uyarı ve üstü. */
enum class ServiceLogLevel(val wire: String?) {
    All(null),
    Error("error"),
    Warning("warning"),
}

private fun enc(value: String): String = URLEncoder.encode(value, "UTF-8")

/** The query of a logs request, its values encoded and clamped to the server's bounds. */
fun serviceLogsQuery(unit: String, sinceMinutes: Int, level: ServiceLogLevel, limit: Int = SERVICE_LOG_LIMIT): String =
    buildString {
        append("unit=").append(enc(unit))
        append("&sinceMinutes=").append(sinceMinutes.coerceIn(1, 10080))
        append("&limit=").append(limit.coerceIn(1, 1000))
        level.wire?.let { append("&level=").append(it) }
    }

/** How a line is coloured. */
enum class LogSeverity { Error, Warning, Normal }

fun logSeverity(level: String): LogSeverity = when (level.trim().lowercase()) {
    "error", "err", "crit", "critical", "alert", "emerg", "emergency", "fatal" -> LogSeverity.Error
    "warning", "warn" -> LogSeverity.Warning
    else -> LogSeverity.Normal
}

data class ServiceLogEntry(
    /** Epoch milliseconds, or 0 when the time could not be read. */
    val timeMs: Long,
    val level: String,
    val unit: String,
    val message: String,
)

data class RepeatedLog(val count: Int, val sample: String)

data class ServiceLogs(
    /** Oldest first (the server sends newest first). */
    val entries: List<ServiceLogEntry>,
    val repeated: List<RepeatedLog>,
    val truncated: Boolean,
    val limitations: List<String>,
    val observedAt: String?,
)

private fun JSONObject.timeMs(key: String): Long {
    if (isNull(key) || !has(key)) return 0
    val value = opt(key)
    if (value is Number) {
        val n = value.toDouble()
        // Seconds or milliseconds since the epoch.
        return if (n > 1e12) n.toLong() else (n * 1000).toLong()
    }
    return optNullable(key)?.let(::parseTime) ?: 0
}

fun parseServiceLogs(json: JSONObject): ServiceLogs {
    val array = json.optJSONArray("entries")
    val entries = if (array == null) emptyList() else (0 until array.length()).mapNotNull { i ->
        val e = array.optJSONObject(i) ?: return@mapNotNull null
        ServiceLogEntry(
            timeMs = e.timeMs("time"),
            level = e.optNullable("level")?.trim()?.lowercase().orEmpty(),
            unit = e.optNullable("unit")?.trim().orEmpty(),
            message = e.optNullable("message").orEmpty(),
        )
    }
    val newestFirst = json.optNullable("order")?.let { it == "newest_first" } ?: true
    val rep = json.optJSONArray("repeated")
    val repeated = if (rep == null) emptyList() else (0 until rep.length()).mapNotNull { i ->
        val r = rep.optJSONObject(i) ?: return@mapNotNull null
        val sample = r.optNullable("sample") ?: return@mapNotNull null
        RepeatedLog(r.optLongOrNull("count")?.toInt() ?: 0, sample)
    }
    val lim = json.optJSONArray("limitations")
    val limitations = if (lim == null) emptyList() else
        (0 until lim.length()).mapNotNull { i -> lim.optString(i).trim().takeIf { it.isNotEmpty() && it != "null" } }
    return ServiceLogs(
        entries = if (newestFirst) entries.reversed() else entries,
        repeated = repeated,
        truncated = json.optBooleanOrNull("truncated") ?: false,
        limitations = limitations,
        observedAt = json.optNullable("observedAt"),
    )
}

/** "14:05:09" today, "2026-12-10 14:05:09" before today; "" for an unknown time. */
fun formatLogTime(
    timeMs: Long,
    nowMs: Long,
    zone: ZoneId = ZoneId.systemDefault(),
    locale: Locale = Locale.getDefault(),
): String {
    if (timeMs <= 0) return ""
    val instant = Instant.ofEpochMilli(timeMs)
    val today = Instant.ofEpochMilli(nowMs).atZone(zone).toLocalDate()
    val day = instant.atZone(zone).toLocalDate()
    val pattern = if (day == today) "HH:mm:ss" else "yyyy-MM-dd HH:mm:ss"
    return DateTimeFormatter.ofPattern(pattern, locale).withZone(zone).format(instant)
}

/** One line as copied: "<time> <level> <message>". */
fun formatLogLine(entry: ServiceLogEntry, nowMs: Long, zone: ZoneId = ZoneId.systemDefault()): String =
    listOf(formatLogTime(entry.timeMs, nowMs, zone), entry.level, entry.message).filter { it.isNotBlank() }.joinToString(" ")

/** Entries whose message (or level) contains [query], ignoring case; blank keeps every entry. */
fun filterServiceLogs(entries: List<ServiceLogEntry>, query: String): List<ServiceLogEntry> {
    val q = query.trim()
    if (q.isEmpty()) return entries
    return entries.filter { it.message.contains(q, ignoreCase = true) || it.level.contains(q, ignoreCase = true) }
}
