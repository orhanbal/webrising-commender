package app.wecommander.mobile

import org.json.JSONArray
import org.json.JSONObject

// Alarm "Ayrıntılar" (INF-22): the read-only evidence bundle of GET /api/alerts/{id}/context — the
// alert, the last 1-minute samples, a timeline, failed services, unhealthy containers and the
// error/warning log lines of the machine. Live sections can each be {"error"}; "partial" says one
// was missing. Every text from the machine stays plain text and is never acted on. The screen is
// AlertDetailsScreen.kt.

data class IncidentTarget(
    /** "device" or "ssh". */
    val kind: String,
    val id: String,
    val name: String,
    val platform: String,
    val online: Boolean?,
    val lastSeen: Long?,
)

/** kind: alert_opened, alert_resolved, alert_acknowledged, power, control, offline or online. */
data class IncidentEvent(val at: Long?, val kind: String, val text: String)

/**
 * One 1-minute sample; percentages and °C, null when the sample did not have it: the hottest GPU,
 * the busiest GPU, the fullest VRAM and the CPU temperature (INF-14).
 */
data class IncidentSample(
    val at: Long?,
    val cpu: Double?,
    val memory: Double?,
    val disk: Double?,
    val load1: Double?,
    val swap: Double?,
    val online: Boolean?,
    val gpuTempMax: Double? = null,
    val gpuUtilMax: Double? = null,
    val gpuMemPct: Double? = null,
    val cpuTemp: Double? = null,
)

/** A failed service or an unhealthy container: its name and, when given, its state. */
data class IncidentEntry(val name: String, val detail: String)

/** One error or warning line written by a program on the machine (untrusted text). */
data class IncidentLogLine(val at: Long?, val unit: String, val priority: String, val text: String)

data class IncidentContext(
    val generatedAt: Long?,
    val windowFrom: Long?,
    val windowTo: Long?,
    val target: IncidentTarget?,
    val alert: AlertItem?,
    val openAlerts: List<AlertItem>,
    /** Newest first, as the server sends it. */
    val timeline: List<IncidentEvent>,
    /** Oldest first, as the server sends it. */
    val samples: List<IncidentSample>,
    val failedServices: List<IncidentEntry>,
    val servicesError: String?,
    val unhealthyContainers: List<IncidentEntry>,
    val containersError: String?,
    /** "journal", "eventlog", "unifiedlog" or null. */
    val logSource: String?,
    val logs: List<IncidentLogLine>,
    val logsError: String?,
    val partial: Boolean,
    val truncated: Boolean,
    val notice: String,
    /** The whole answer, indented, for "Kopyala" (pasted into an AI chat as it is). */
    val json: String,
)

/** The details table shows this many of the newest samples. */
const val INCIDENT_SHOWN_SAMPLES = 15

private fun JSONObject.str(key: String): String? = when (val v = opt(key)) {
    is String -> v
    is Number -> v.toString()
    else -> null
}

private fun JSONObject.num(key: String): Double? = (opt(key) as? Number)?.toDouble()?.takeIf { !it.isNaN() }

private fun JSONObject.bool(key: String): Boolean? = opt(key) as? Boolean

private fun JSONObject.time(key: String): Long? = str(key)?.let(::parseTime)?.takeIf { it > 0 }

private fun JSONArray?.values(): List<Any> = if (this == null) emptyList() else (0 until length()).mapNotNull { opt(it) }

/** A service or container: a plain string, or an object with a name and a state. */
private fun incidentEntry(value: Any): IncidentEntry? {
    if (value is String) return IncidentEntry(value, "")
    if (value !is JSONObject) return null
    val name = value.str("name") ?: value.str("unit") ?: value.str("id") ?: ""
    val detail = listOf("state", "status", "subState", "description")
        .mapNotNull { value.str(it)?.takeIf(String::isNotBlank) }.distinct().joinToString(" · ")
    return if (name.isEmpty() && detail.isEmpty()) null else IncidentEntry(name, detail)
}

/** A live section: {"error"} or {"<key>": [...]}. */
private fun section(json: JSONObject?, key: String): Pair<List<IncidentEntry>, String?> {
    if (json == null) return emptyList<IncidentEntry>() to null
    json.str("error")?.let { return emptyList<IncidentEntry>() to it }
    return json.optJSONArray(key).values().mapNotNull(::incidentEntry) to null
}

fun parseIncidentContext(json: JSONObject): IncidentContext {
    val target = json.optJSONObject("target")?.let { t ->
        IncidentTarget(
            kind = t.str("kind") ?: "device",
            id = t.str("id").orEmpty(),
            name = t.str("name").orEmpty(),
            platform = t.str("platform").orEmpty(),
            online = t.bool("online"),
            lastSeen = t.time("lastSeen"),
        )
    }
    val window = json.optJSONObject("window")
    val (services, servicesError) = section(json.optJSONObject("services"), "failed")
    val (containers, containersError) = section(json.optJSONObject("containers"), "unhealthy")
    val logs = json.optJSONObject("logs")
    return IncidentContext(
        generatedAt = json.time("generatedAt"),
        windowFrom = window?.time("from"),
        windowTo = window?.time("to"),
        target = target,
        alert = json.optJSONObject("alert")?.let(AlertItem::from),
        openAlerts = json.optJSONArray("openAlerts").values().mapNotNull { (it as? JSONObject)?.let(AlertItem::from) },
        timeline = json.optJSONArray("timeline").values().mapNotNull { e ->
            (e as? JSONObject)?.let { IncidentEvent(it.time("at"), it.str("kind").orEmpty(), it.str("text").orEmpty()) }
        },
        samples = json.optJSONObject("metrics")?.optJSONArray("samples").values().mapNotNull { s ->
            (s as? JSONObject)?.let {
                IncidentSample(it.time("at"), it.num("cpu"), it.num("memory"), it.num("disk"), it.num("load1"), it.num("swap"), it.bool("online"),
                    it.num("gpuTempMax"), it.num("gpuUtilMax"), it.num("gpuMemPct"), it.num("cpuTemp"),
                )
            }
        },
        failedServices = services,
        servicesError = servicesError,
        unhealthyContainers = containers,
        containersError = containersError,
        logSource = logs?.str("source"),
        logs = logs?.optJSONArray("lines").values().mapNotNull { l ->
            when (l) {
                is JSONObject -> IncidentLogLine(l.time("at"), l.str("unit").orEmpty(), l.str("priority").orEmpty(), l.str("text").orEmpty())
                is String -> IncidentLogLine(null, "", "", l)
                else -> null
            }
        },
        logsError = logs?.str("error"),
        partial = json.bool("partial") ?: false,
        truncated = json.bool("truncated") ?: false,
        notice = json.str("notice").orEmpty(),
        json = json.toString(2),
    )
}

/** GET /api/alerts/{id}/context, optionally with the window in minutes (5…1440). */
fun incidentContextPath(alertId: String, minutes: Int? = null): String =
    "/api/alerts/${alertId.lowercase()}/context" + (minutes?.let { "?minutes=${it.coerceIn(5, 1440)}" } ?: "")

/** The newest samples, newest first. */
fun latestIncidentSamples(context: IncidentContext, count: Int = INCIDENT_SHOWN_SAMPLES): List<IncidentSample> =
    context.samples.sortedByDescending { it.at ?: 0L }.take(count)

/** The table gets a GPU temperature column when any of these samples has one. */
fun hasGpuTemp(samples: List<IncidentSample>): Boolean = samples.any { it.gpuTempMax != null }

/** The table gets a CPU temperature column when any of these samples has one. */
fun hasCpuTemp(samples: List<IncidentSample>): Boolean = samples.any { it.cpuTemp != null }

/** A temperature as the table shows it: "72" (the column says °C), "–" when missing. */
fun incidentTemperature(value: Double?): String = value?.takeIf { it.isFinite() }?.let { Math.round(it).toString() } ?: "–"

/** A percentage as the table shows it: "92" (the column says %), "–" when missing. */
fun incidentPercent(value: Double?): String = value?.let { Math.round(it).toString() } ?: "–"
