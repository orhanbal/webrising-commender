package app.wecommander.mobile

import org.json.JSONObject
import java.util.Locale

/**
 * İzleme (live monitoring) and remote agent update: the models of
 * GET /api/fleet/health and the plain logic behind the screen (no Android
 * types here, so it is covered by JVM unit tests).
 */

data class FleetHealth(
    val cpuPercent: Double?,
    val memoryPercent: Double?,
    val memoryTotalBytes: Long?,
    val diskPercent: Double?,
    val diskMount: String?,
    val diskTotalBytes: Long?,
    val diskAvailableBytes: Long?,
    val networkReceivedBytes: Long?,
    val networkTransmittedBytes: Long?,
    val load1: Double?,
    val uptimeSeconds: Long?,
    val processCount: Long?,
    val observedAt: String?,
) {
    companion object {
        fun from(json: JSONObject) = FleetHealth(
            cpuPercent = json.optDoubleOrNull("cpuPercent"),
            memoryPercent = json.optDoubleOrNull("memoryPercent"),
            memoryTotalBytes = json.optLongOrNull("memoryTotalBytes"),
            diskPercent = json.optDoubleOrNull("diskPercent"),
            diskMount = json.optNullable("diskMount"),
            diskTotalBytes = json.optLongOrNull("diskTotalBytes"),
            diskAvailableBytes = json.optLongOrNull("diskAvailableBytes"),
            networkReceivedBytes = json.optLongOrNull("networkReceivedBytes"),
            networkTransmittedBytes = json.optLongOrNull("networkTransmittedBytes"),
            load1 = json.optDoubleOrNull("load1"),
            uptimeSeconds = json.optLongOrNull("uptimeSeconds"),
            processCount = json.optLongOrNull("processCount"),
            observedAt = json.optNullable("observedAt"),
        )
    }
}

data class FleetItem(
    val id: String,
    val name: String,
    val platform: String?,
    val agentVersion: String?,
    val online: Boolean,
    val health: FleetHealth?,
    /** null, "timeout", "offline" or a short error text. */
    val error: String?,
) {
    companion object {
        fun from(json: JSONObject) = FleetItem(
            id = json.getString("id"),
            name = json.optString("name"),
            platform = json.optNullable("platform"),
            agentVersion = json.optNullable("agentVersion"),
            online = json.optBoolean("online"),
            health = json.optJSONObject("health")?.let(FleetHealth::from),
            error = json.optNullable("error"),
        )
    }
}

fun parseFleetHealth(json: JSONObject): List<FleetItem> {
    val array = json.optJSONArray("items") ?: return emptyList()
    return (0 until array.length()).mapNotNull { array.optJSONObject(it) }.mapNotNull {
        runCatching { FleetItem.from(it) }.getOrNull()
    }
}

fun JSONObject.optDoubleOrNull(key: String): Double? {
    if (!has(key) || isNull(key)) return null
    val value = opt(key)
    return if (value is Number) value.toDouble().takeIf { it.isFinite() } else null
}

fun JSONObject.optLongOrNull(key: String): Long? = optDoubleOrNull(key)?.toLong()

fun JSONObject.optBooleanOrNull(key: String): Boolean? {
    if (!has(key) || isNull(key)) return null
    return opt(key) as? Boolean
}

// ---- network rate from the totals of two polls ----

/** Received / transmitted bytes per second; either may be null (unknown). */
data class NetRate(val rxPerSecond: Double?, val txPerSecond: Double?)

/**
 * Bytes per second between two totals. null on the first poll, for missing
 * numbers, for no elapsed time and when the total went down (reboot or
 * counter reset).
 */
fun rate(previous: Long?, current: Long?, seconds: Double): Double? {
    if (previous == null || current == null || seconds <= 0.0) return null
    val delta = current - previous
    if (delta < 0) return null
    return delta / seconds
}

/**
 * Keeps the previous sample of every device and turns network totals into
 * rates. The server caches a reply for a few seconds, so a poll that sees the
 * same sample again keeps the rate from before instead of blanking it.
 */
class RateTracker {
    private data class Sample(val rx: Long?, val tx: Long?, val atMs: Long)

    private val samples = mutableMapOf<String, Sample>()
    private val rates = mutableMapOf<String, NetRate>()

    /** [atMs]: when the sample was taken (the agent's observedAt, else the poll time). */
    fun update(deviceId: String, rx: Long?, tx: Long?, atMs: Long): NetRate? {
        val previous = samples[deviceId]
        if (previous != null && atMs <= previous.atMs) return rates[deviceId]
        samples[deviceId] = Sample(rx, tx, atMs)
        if (previous == null) {
            rates.remove(deviceId)
            return null
        }
        val seconds = (atMs - previous.atMs) / 1000.0
        val next = NetRate(rate(previous.rx, rx, seconds), rate(previous.tx, tx, seconds))
        rates[deviceId] = next
        return next
    }

    /** An offline device starts again from a first poll when it is back. */
    fun forget(deviceId: String) {
        samples.remove(deviceId)
        rates.remove(deviceId)
    }

    /** Only the devices still listed are kept. */
    fun retain(ids: Set<String>) {
        samples.keys.retainAll(ids)
        rates.keys.retainAll(ids)
    }
}

// ---- formatting ----

/** "512 B", "1.5 KB", "120 GB" (1024-based), with the locale's decimal sign. */
fun formatBytes(bytes: Double, locale: Locale = Locale.getDefault()): String {
    val units = listOf("B", "KB", "MB", "GB", "TB", "PB")
    var value = if (bytes.isFinite() && bytes > 0) bytes else 0.0
    var unit = 0
    while (value >= 1024 && unit < units.size - 1) {
        value /= 1024
        unit++
    }
    val number = when {
        unit == 0 -> String.format(locale, "%.0f", value)
        value >= 100 -> String.format(locale, "%.0f", value)
        else -> String.format(locale, "%.1f", value)
    }
    return "$number ${units[unit]}"
}

fun formatBytes(bytes: Long, locale: Locale = Locale.getDefault()) = formatBytes(bytes.toDouble(), locale)

/** "1.2 MB/s"; null stays blank (first poll). */
fun formatRate(bytesPerSecond: Double?, locale: Locale = Locale.getDefault()): String? =
    bytesPerSecond?.let { formatBytes(it, locale) + "/s" }

/** "42%" (no decimals). */
fun formatPercent(percent: Double): String = String.format(Locale.ROOT, "%.0f%%", percent)

fun formatLoad(load: Double, locale: Locale = Locale.getDefault()): String = String.format(locale, "%.2f", load)

/** Units of an uptime, in the person's language: "g"/"sa"/"dk" or "d"/"h"/"min". */
data class UptimeUnits(val day: String, val hour: String, val minute: String)

/** "3 g 4 sa"; under a day "4 sa 12 dk"; under an hour "12 dk". */
fun formatUptime(seconds: Long, units: UptimeUnits): String {
    val s = seconds.coerceAtLeast(0)
    val days = s / 86_400
    val hours = (s % 86_400) / 3_600
    val minutes = (s % 3_600) / 60
    return when {
        days > 0 -> "$days ${units.day} $hours ${units.hour}"
        hours > 0 -> "$hours ${units.hour} $minutes ${units.minute}"
        else -> "$minutes ${units.minute}"
    }
}

enum class Level { Normal, Warning, Danger }

/** ≥ 90 % danger, ≥ 75 % warning, else normal. */
fun percentLevel(percent: Double?): Level = when {
    percent == null -> Level.Normal
    percent >= 90.0 -> Level.Danger
    percent >= 75.0 -> Level.Warning
    else -> Level.Normal
}

/** The bar's filled part, 0..1. */
fun barFraction(percent: Double?): Float = ((percent ?: 0.0) / 100.0).coerceIn(0.0, 1.0).toFloat()

// ---- remote agent update ----

/** Only admins and owners may start an update; an unknown role still shows the button (the server answers 403). */
fun canUpdateRole(role: String?): Boolean = role.isNullOrEmpty() || role == "admin" || role == "owner"

/** The update button shows only when the server knows a newer build and no request is pending. */
fun showUpdateButton(device: Device): Boolean = device.updateAvailable == true && device.updateRequestedAt == null

/** "Update all": devices with an update that are online and have no pending request. */
fun updatableDevices(devices: List<Device>): List<Device> = devices.filter { showUpdateButton(it) && it.online }

enum class UpdateOutcome { Requested, Started, NeedsRoot, Offline, Forbidden, Failed }

/** The gateway's reply to POST /api/devices/{id}/update. */
fun updateOutcome(status: String?): UpdateOutcome = when (status) {
    "requested" -> UpdateOutcome.Requested
    "started" -> UpdateOutcome.Started
    else -> UpdateOutcome.Failed
}

fun updateOutcome(error: Api.Error): UpdateOutcome = when {
    error is Api.Error.Http && error.code == "needs_root" -> UpdateOutcome.NeedsRoot
    error is Api.Error.Http && error.code == "device_offline" -> UpdateOutcome.Offline
    error is Api.Error.Http && (error.status == 403 || error.code == "forbidden" || error.code == "admin_role_required") ->
        UpdateOutcome.Forbidden
    else -> UpdateOutcome.Failed
}

/** The one command that gives a Linux agent root once, so later updates run from the apps. */
const val ROOT_INSTALL_COMMAND = "curl -fsSL https://wecommander.app/install.sh | sudo bash"
