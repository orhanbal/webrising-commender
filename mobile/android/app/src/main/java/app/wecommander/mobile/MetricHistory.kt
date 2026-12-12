package app.wecommander.mobile

import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max

// "Geçmiş" (INF-15): the metric history of an agent device or shared SSH server — GET
// /api/devices/{id}/metrics?range=… or /api/ssh-targets/{id}/metrics?range=… — read here, drawn by
// HistoryScreen.kt. Buckets without samples are left out by the server; a line breaks where two
// points are further apart than 1.5 × stepSeconds, and stretches with online < 0.5 are shaded.

/** One bucket: its start (epoch ms), the share of samples online (0…1) and each series' value. */
data class MetricPoint(val t: Long, val online: Double?, val values: Map<String, Double?>) {
    operator fun get(series: String): Double? = values[series]
}

data class MetricHistory(
    /** "device" or "ssh". */
    val targetKind: String = "device",
    val targetId: String = "",
    val targetName: String = "",
    val range: String = METRIC_DEFAULT_RANGE,
    val stepSeconds: Int = 300,
    val from: Long? = null,
    val to: Long? = null,
    /** Oldest first. */
    val points: List<MetricPoint> = emptyList(),
    /** The series this app draws, in chart order, that have at least one value. */
    val series: List<String> = emptyList(),
)

/** One unbroken run of a line: (time ms, value) pairs. */
data class MetricSegment(val points: List<Pair<Long, Double>>)

/** A stretch where the machine was mostly offline. */
data class MetricSpan(val from: Long, val to: Long)

const val METRIC_DEFAULT_RANGE = "24h"

/** The ranges of the picker, shortest first. */
val METRIC_RANGES = listOf("1h", "6h", "24h", "7d", "30d", "90d", "1y")

/** Every series this app knows, in the order the charts stack. */
val METRIC_SERIES = listOf("cpu", "mem", "disk", "load1", "swap", "gpuTemp", "gpuUtil", "gpuMem", "cpuTemp")

private val METRIC_FIELDS = listOf("cpu", "cpuMax", "mem", "memMax", "disk", "load1", "swap", "gpuTemp", "gpuUtil", "gpuMem", "cpuTemp")

fun isMetricRange(range: String?): Boolean = range != null && range in METRIC_RANGES

/** How long a range is, in ms. */
fun metricRangeMillis(range: String): Long = when (range) {
    "1h" -> 3_600_000L
    "6h" -> 6 * 3_600_000L
    "7d" -> 7 * 86_400_000L
    "30d" -> 30 * 86_400_000L
    "90d" -> 90 * 86_400_000L
    "1y" -> 365 * 86_400_000L
    else -> 24 * 3_600_000L
}

/** The bucket size the server uses for a range (when its reply does not say). */
fun metricStepFor(range: String): Int = when (range) {
    "1h", "6h" -> 60
    "7d" -> 3600
    "30d" -> 6 * 3600
    "90d", "1y" -> 86_400
    else -> 300
}

/** Axis times as HH:mm up to a day, as dd.MM beyond. */
fun metricShowsClock(range: String): Boolean = metricRangeMillis(range) <= 24 * 3_600_000L

/** "{base}/metrics?range=…"; an unknown range asks for the default; null when the id is not one the server accepts. */
fun metricHistoryPath(ref: PermissionRef, range: String): String? =
    hostPath(ref, "/metrics?range=" + if (isMetricRange(range)) range else METRIC_DEFAULT_RANGE)

/** The bucket's highest value, drawn faintly beside the average. */
fun metricMaxSeriesOf(series: String): String? = when (series) {
    "cpu" -> "cpuMax"
    "mem" -> "memMax"
    else -> null
}

/** Percent series share a fixed 0–100 axis; load and temperatures scale to their values. */
fun isPercentSeries(series: String): Boolean = series in setOf("cpu", "mem", "disk", "swap", "gpuUtil", "gpuMem")

fun isTemperatureSeries(series: String): Boolean = series == "gpuTemp" || series == "cpuTemp"

private fun JSONObject.text(key: String): String? = opt(key).let { v -> if (v is String) v else (v as? Number)?.toString() }

private fun JSONObject.number(key: String): Double? = (opt(key) as? Number)?.toDouble()?.takeIf { it.isFinite() }

private fun JSONObject.instant(key: String): Long? = text(key)?.let(::parseTime)?.takeIf { it > 0 }

fun parseMetricHistory(json: JSONObject): MetricHistory {
    val range = json.text("range")?.takeIf(::isMetricRange) ?: METRIC_DEFAULT_RANGE
    val step = json.number("stepSeconds")?.takeIf { it >= 1 }?.toInt() ?: metricStepFor(range)
    val target = json.optJSONObject("target")
    val array = json.optJSONArray("points") ?: JSONArray()
    val points = (0 until array.length()).mapNotNull { i ->
        val p = array.optJSONObject(i) ?: return@mapNotNull null
        val at = p.instant("t") ?: return@mapNotNull null
        MetricPoint(at, p.number("online"), METRIC_FIELDS.associateWith { p.number(it) })
    }.sortedBy { it.t }
    // Only series this app draws, in chart order, and only those with a value (also when the list is missing).
    val listed = json.optJSONArray("series")?.let { names -> (0 until names.length()).mapNotNull { names.opt(it) as? String }.toSet() }
    val series = METRIC_SERIES.filter { name -> (listed == null || name in listed) && points.any { it[name] != null } }
    return MetricHistory(
        targetKind = target?.text("kind") ?: "device",
        targetId = target?.text("id").orEmpty(),
        targetName = target?.text("name").orEmpty(),
        range = range,
        stepSeconds = step,
        from = json.instant("from"),
        to = json.instant("to"),
        points = points,
        series = series,
    )
}

/** Two points further apart than this (ms) are not joined. */
fun metricGapLimit(stepSeconds: Int): Long = (1.5 * max(1, stepSeconds) * 1000).toLong()

/** The runs of [series] to draw: a bucket without the value, or a gap over 1.5 × step, starts a new run. */
fun metricSegments(history: MetricHistory, series: String): List<MetricSegment> {
    val limit = metricGapLimit(history.stepSeconds)
    val segments = mutableListOf<MetricSegment>()
    var run = mutableListOf<Pair<Long, Double>>()
    var previous: Long? = null
    for (p in history.points) {
        val v = p[series]
        val prev = previous
        if (v == null || (prev != null && p.t - prev > limit)) {
            if (run.isNotEmpty()) segments += MetricSegment(run)
            run = mutableListOf()
        }
        if (v != null) run += p.t to v
        previous = p.t
    }
    if (run.isNotEmpty()) segments += MetricSegment(run)
    return segments
}

/** Mostly-offline buckets (online < 0.5), each covering its step or up to the next bucket; touching ones merge. */
fun metricOfflineSpans(history: MetricHistory): List<MetricSpan> {
    val step = max(1, history.stepSeconds) * 1000L
    val spans = mutableListOf<MetricSpan>()
    history.points.forEachIndexed { i, p ->
        val online = p.online ?: return@forEachIndexed
        if (online >= 0.5) return@forEachIndexed
        var end = p.t + step
        history.points.getOrNull(i + 1)?.let { if (it.t < end) end = it.t }
        val last = spans.lastOrNull()
        if (last != null && last.to >= p.t) spans[spans.size - 1] = last.copy(to = end)
        else spans += MetricSpan(p.t, end)
    }
    return spans
}

/** The span the charts show: the reply's from/to, else the points', else the range up to [nowMs]. */
fun metricWindow(history: MetricHistory, nowMs: Long): Pair<Long, Long> {
    val to = history.to ?: history.points.lastOrNull()?.let { it.t + history.stepSeconds * 1000L } ?: nowMs
    val from = history.from ?: history.points.firstOrNull()?.t ?: (to - metricRangeMillis(history.range))
    return from to if (to > from) to else from + max(60, history.stepSeconds) * 1000L
}

/** The vertical axis: 0–100 for percentages; temperatures rounded to tens around the values; load from 0. */
fun metricAxis(history: MetricHistory, series: String): Pair<Double, Double> {
    if (isPercentSeries(series)) return 0.0 to 100.0
    val maxSeries = metricMaxSeriesOf(series)
    val values = history.points.mapNotNull { it[series] } + (maxSeries?.let { m -> history.points.mapNotNull { it[m] } } ?: emptyList())
    if (values.isEmpty()) return 0.0 to 1.0
    val lo = values.min()
    val hi = values.max()
    if (isTemperatureSeries(series)) {
        val min = max(0.0, floor((lo - 5) / 10) * 10)
        val top = ceil((hi + 5) / 10) * 10
        return min to max(top, min + 10)
    }
    return 0.0 to max(1.0, ceil(hi * 1.2 * 10) / 10)
}

/** The point nearest to [atMs] (touch / hover); null when there are none. */
fun metricNearest(history: MetricHistory, atMs: Long): MetricPoint? {
    val points = history.points
    if (points.isEmpty()) return null
    var lo = 0
    var hi = points.size - 1
    while (lo < hi) {
        val mid = (lo + hi) / 2
        if (points[mid].t < atMs) lo = mid + 1 else hi = mid
    }
    if (lo > 0 && abs(atMs - points[lo - 1].t) <= abs(points[lo].t - atMs)) lo--
    return points[lo]
}

/** [count] evenly spaced times for the horizontal axis labels. */
fun metricTicks(from: Long, to: Long, count: Int = 4): List<Long> {
    val n = max(2, count)
    return (0 until n).map { from + (to - from) * it / (n - 1) }
}

/** The newest value of a series. */
fun metricLatest(history: MetricHistory, series: String): Double? = history.points.lastOrNull { it[series] != null }?.get(series)

/** An axis label in the viewer's time: "14:30" up to a day, "12.12" beyond. */
fun metricAxisText(atMs: Long, range: String, zone: ZoneId = ZoneId.systemDefault()): String =
    DateTimeFormatter.ofPattern(if (metricShowsClock(range)) "HH:mm" else "dd.MM", Locale.ROOT).format(Instant.ofEpochMilli(atMs).atZone(zone))

/** A touched point's time: "14:30" up to a day, "12.12 14:00" for hourly buckets, "12.12.2026" for days. */
fun metricPointTime(atMs: Long, range: String, stepSeconds: Int, zone: ZoneId = ZoneId.systemDefault()): String {
    val pattern = when {
        metricShowsClock(range) -> "HH:mm"
        stepSeconds >= 86_400 -> "dd.MM.yyyy"
        else -> "dd.MM HH:mm"
    }
    return DateTimeFormatter.ofPattern(pattern, Locale.ROOT).format(Instant.ofEpochMilli(atMs).atZone(zone))
}

/** A value as the chart reads it: "42.5%" ("%42,5" in Turkish), "1.25", "72 °C"; "–" when missing. */
fun metricValueText(series: String, value: Double?, locale: Locale = Locale.getDefault()): String {
    if (value == null || !value.isFinite()) return "–"
    if (isTemperatureSeries(series)) return "${Math.round(value)} °C"
    val text = java.text.DecimalFormat(if (isPercentSeries(series)) "0.#" else "0.##", java.text.DecimalFormatSymbols.getInstance(locale)).format(value)
    // "%42" in Turkish, "42%" elsewhere.
    return if (!isPercentSeries(series)) text else if (locale.language == "tr") "%$text" else "$text%"
}

/** The device or SSH server whose history an alert's details can open; null for an endpoint check's alert or an id the server refuses. */
fun alertHistoryRef(alert: AlertItem): PermissionRef? =
    if (alert.isEndpoint) null else alert.ref?.takeIf { it.basePath != null }
