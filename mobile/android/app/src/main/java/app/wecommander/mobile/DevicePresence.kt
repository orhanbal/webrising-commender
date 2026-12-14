package app.wecommander.mobile

import org.json.JSONObject
import kotlin.math.roundToInt

/**
 * Pre-sign-in presence (docs/DEVICE_PRESENCE.md): a Windows PC that is on while no one has
 * signed in is "booted". The apps show it as "Açık, oturum açılmadı" in amber, with its boot
 * time, CPU, memory and disk, never as offline; nothing else can be done on it until someone
 * signs in. Older gateways send no `state`: then `online` decides as before.
 * Plain Kotlin (no Android types), covered by JVM unit tests.
 */

const val DEVICE_ONLINE = "online"
const val DEVICE_BOOTED = "booted"
const val DEVICE_OFFLINE = "offline"

/** "online" (connected), "booted" or "offline"; connected always wins. */
fun deviceState(online: Boolean, raw: String?): String = when {
    online -> DEVICE_ONLINE
    raw == DEVICE_BOOTED -> DEVICE_BOOTED
    else -> DEVICE_OFFLINE
}

data class PresenceDisk(val mount: String, val usedBytes: Double, val totalBytes: Double)

data class PresenceMetrics(
    val cpuPercent: Double? = null,
    val memUsedBytes: Double? = null,
    val memTotalBytes: Double? = null,
    val disks: List<PresenceDisk> = emptyList(),
) {
    /** Memory in use, 0-100 (null: not known). */
    val memoryPercent: Double?
        get() {
            val used = memUsedBytes ?: return null
            val total = memTotalBytes?.takeIf { it > 0 } ?: return null
            return (used / total * 100).coerceIn(0.0, 100.0)
        }

    /** The fullest disk and how full it is (null: none known). */
    val fullestDisk: Pair<String, Double>?
        get() = disks.filter { it.totalBytes > 0 }
            .map { it.mount to (it.usedBytes / it.totalBytes * 100).coerceIn(0.0, 100.0) }
            .maxByOrNull { it.second }
}

/** The Windows helper's report while "booted". */
data class DevicePresence(val at: String?, val bootedAt: String?, val metrics: PresenceMetrics?)

fun parsePresence(json: JSONObject): DevicePresence {
    val metrics = json.optJSONObject("metrics")?.let { m ->
        val disks = m.optJSONArray("disks")
        PresenceMetrics(
            cpuPercent = m.optDoubleOrNull("cpuPercent"),
            memUsedBytes = m.optDoubleOrNull("memUsedBytes"),
            memTotalBytes = m.optDoubleOrNull("memTotalBytes"),
            disks = if (disks == null) emptyList() else (0 until disks.length()).mapNotNull { i ->
                val d = disks.optJSONObject(i) ?: return@mapNotNull null
                val total = d.optDoubleOrNull("totalBytes") ?: return@mapNotNull null
                PresenceDisk(d.optString("mount"), d.optDoubleOrNull("usedBytes") ?: 0.0, total)
            },
        )
    }
    return DevicePresence(json.optNullable("at"), json.optNullable("bootedAt"), metrics)
}

/** The texts of a presence summary, in the app's language (string resources with one argument). */
data class PresenceTexts(
    val booted: (String) -> String,
    val cpu: (String) -> String,
    val memory: (String) -> String,
    val disk: (String) -> String,
)

/** A percent as the app writes it ("7"), rounded. */
fun presencePercent(value: Double): String = value.roundToInt().toString()

/** "Açılış: 43 dk önce · CPU %8 · Bellek %25 · Disk %90 (D:\)", each part when known. */
fun presenceSummary(presence: DevicePresence?, nowMs: Long, texts: PresenceTexts, ago: AgoTexts): String {
    if (presence == null) return ""
    val parts = mutableListOf<String>()
    presence.bootedAt?.let { runCatching { parseTime(it) }.getOrNull() }
        ?.let { formatAgo(it, nowMs, ago) }
        ?.let { parts += texts.booted(it) }
    val m = presence.metrics
    m?.cpuPercent?.let { parts += texts.cpu(presencePercent(it.coerceIn(0.0, 100.0))) }
    m?.memoryPercent?.let { parts += texts.memory(presencePercent(it)) }
    m?.fullestDisk?.let { (mount, pct) ->
        parts += texts.disk(presencePercent(pct)) + if (mount.isNotEmpty()) " ($mount)" else ""
    }
    return parts.joinToString(" · ")
}
