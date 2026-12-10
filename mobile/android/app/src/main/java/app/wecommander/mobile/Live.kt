package app.wecommander.mobile

import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/**
 * Canlı Akış (live AI activity): the model of GET /api/live/activity, the
 * long-poll cursor and the terminal-like line format. No Android types here,
 * so it is covered by JVM unit tests.
 */

data class LiveLine(
    val seq: Long,
    val at: String?,
    /** "start" or "done" (an AI tool call), "event" (a remote update step); unknown kinds show as plain lines. */
    val kind: String,
    val callId: String?,
    val deviceId: String?,
    val tool: String,
    /** null, "success", "error", "denied", "approval_pending", … */
    val outcome: String?,
    val risk: String?,
    val summary: String?,
    val durationMs: Long?,
    val actor: String?,
    val via: String?,
) {
    companion object {
        fun from(json: JSONObject) = LiveLine(
            seq = json.optLongOrNull("seq") ?: 0L,
            at = json.optNullable("at"),
            kind = json.optNullable("kind") ?: "start",
            callId = json.optNullable("callId"),
            deviceId = json.optNullable("deviceId"),
            tool = json.optNullable("tool") ?: "?",
            outcome = json.optNullable("outcome"),
            risk = json.optNullable("risk"),
            summary = json.optNullable("summary"),
            durationMs = json.optLongOrNull("durationMs"),
            actor = json.optNullable("actor"),
            via = json.optNullable("via"),
        )
    }
}

data class LivePage(val items: List<LiveLine>, val last: Long?, val bootId: String?)

fun parseLivePage(json: JSONObject): LivePage {
    val array = json.optJSONArray("items")
    val items = if (array == null) emptyList() else (0 until array.length()).mapNotNull { array.optJSONObject(it) }.mapNotNull {
        runCatching { LiveLine.from(it) }.getOrNull()
    }
    return LivePage(items, json.optLongOrNull("last"), json.optNullable("bootId"))
}

const val LIVE_MAX_LINES = 1000

/**
 * Where the long poll continues and the lines kept in memory (the last 1000).
 * Starts at after=0 (the gateway sends the last lines it holds), then follows
 * the highest seq; a new bootId (gateway restart) clears and starts again from 0.
 */
class LiveCursor(private val max: Int = LIVE_MAX_LINES) {
    var after: Long = 0L
        private set
    var bootId: String? = null
        private set
    var lines: List<LiveLine> = emptyList()
        private set

    /** Adds one reply. Returns false when the gateway restarted: the lines were cleared, poll again from 0. */
    fun apply(page: LivePage): Boolean {
        val known = bootId
        if (known != null && page.bootId != null && page.bootId != known) {
            bootId = page.bootId
            after = 0L
            lines = emptyList()
            return false
        }
        if (page.bootId != null) bootId = page.bootId
        val fresh = page.items.filter { it.seq > after }.sortedBy { it.seq }
        if (fresh.isNotEmpty()) lines = (lines + fresh).takeLast(max)
        after = maxOf(after, page.last ?: 0L, fresh.lastOrNull()?.seq ?: 0L)
        return true
    }

    /** A new sign-in starts from nothing. */
    fun reset() {
        after = 0L
        bootId = null
        lines = emptyList()
    }

    /** "Temizle": the screen empties, the poll goes on from where it is. */
    fun clear() {
        lines = emptyList()
    }
}

// ---- line format ----

enum class LiveTone { Start, Success, Danger, Warning, Muted, Update }

/** One line: [prefix] (time and device, muted), [marker] (coloured) and [body]. */
data class LiveRow(val seq: Long, val prefix: String, val marker: String, val body: String, val tone: LiveTone) {
    val text: String get() = "$prefix  $marker $body"
}

const val LIVE_DEVICE_WIDTH = 14

/** The device's name, else the first 8 characters of its id, else "—". */
fun liveDeviceLabel(deviceId: String?, names: Map<String, String>): String {
    if (deviceId.isNullOrEmpty()) return "—"
    return names[deviceId] ?: names[deviceId.lowercase()] ?: deviceId.take(8)
}

/** Pads or cuts to a fixed width, so the columns line up in a monospace font. */
fun padDevice(name: String, width: Int = LIVE_DEVICE_WIDTH): String =
    if (name.length > width) name.take(width - 1) + "…" else name.padEnd(width)

/** "HH:MM:SS" in the phone's time zone; "--:--:--" when unknown. */
fun liveTime(at: String?, zone: ZoneId = ZoneId.systemDefault()): String {
    val ms = at?.let(::parseTime)?.takeIf { it > 0 } ?: return "--:--:--"
    return DateTimeFormatter.ofPattern("HH:mm:ss").withZone(zone).format(Instant.ofEpochMilli(ms))
}

/** [approvalPending]: "onay bekliyor" in the person's language. */
fun formatLiveLine(
    line: LiveLine,
    names: Map<String, String>,
    approvalPending: String,
    zone: ZoneId = ZoneId.systemDefault(),
): LiveRow {
    val prefix = liveTime(line.at, zone) + "  " + padDevice(liveDeviceLabel(line.deviceId, names))
    val summary = line.summary.orEmpty()
    when (line.kind) {
        "start" -> return LiveRow(line.seq, prefix, "▶", "${line.tool}  $summary".trimEnd(), LiveTone.Start)
        "done" -> {}
        // A remote update step: the gateway's ready sentence ("venture: yeni sürüm indiriliyor · %34").
        "event" -> return LiveRow(
            line.seq, prefix, "⬇",
            summary.ifEmpty { "${line.tool} ${line.outcome ?: ""}".trimEnd() },
            when (line.outcome) {
                "success" -> LiveTone.Success
                "error" -> LiveTone.Danger
                else -> LiveTone.Update
            },
        )
        else -> return LiveRow(
            line.seq, prefix, "•", listOf(line.tool, line.outcome.orEmpty(), summary).filter { it.isNotEmpty() }.joinToString("  "),
            LiveTone.Muted,
        )
    }
    return when (line.outcome) {
        "success" -> LiveRow(
            line.seq, prefix, "✓", line.durationMs?.let { "${line.tool}  $it ms" } ?: line.tool, LiveTone.Success,
        )
        "error", "denied" -> LiveRow(
            line.seq, prefix, "✗",
            if (summary.isEmpty()) "${line.tool}  ${line.outcome}" else "${line.tool}  ${line.outcome}: $summary",
            LiveTone.Danger,
        )
        "approval_pending" -> LiveRow(line.seq, prefix, "⏸", "${line.tool}  $approvalPending", LiveTone.Warning)
        else -> LiveRow(line.seq, prefix, "•", "${line.tool} ${line.outcome ?: ""}".trimEnd(), LiveTone.Muted)
    }
}

/** An error the "Sadece hatalar" filter keeps (a failed tool call or a failed update). */
fun isLiveError(line: LiveLine): Boolean =
    (line.kind == "done" && (line.outcome == "error" || line.outcome == "denied")) || (line.kind == "event" && line.outcome == "error")

/** The screen shows the newest line at the top; the cursor keeps them oldest first. */
fun newestFirst(rows: List<LiveRow>): List<LiveRow> = rows.reversed()

/** [deviceId] null: every device. */
fun filterLive(lines: List<LiveLine>, deviceId: String?, errorsOnly: Boolean): List<LiveLine> = lines.filter {
    (deviceId == null || it.deviceId.equals(deviceId, ignoreCase = true)) && (!errorsOnly || isLiveError(it))
}
