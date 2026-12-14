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
    /** null on Windows and from older gateways. */
    val load5: Double? = null,
    val load15: Double? = null,
    val cpuCount: Int? = null,
    /** null when the device has no swap. */
    val swapPercent: Double? = null,
    val swapTotalBytes: Long? = null,
    /** rx + tx error totals since the interfaces came up; null when unknown. */
    val networkErrors: Long? = null,
    /** Up to 4 addresses of the real interfaces; may be empty. */
    val addresses: List<String> = emptyList(),
    val hostname: String? = null,
    /** "Linux 24.04 Ubuntu", "Windows 11 Pro", "Ubuntu 24.04 LTS"; null when unknown or from older gateways. */
    val osVersion: String? = null,
    /** The graphics cards (at most 16, by index); empty when none, unknown or from older agents. */
    val gpus: List<FleetGpu> = emptyList(),
    /** The hottest CPU sensor in °C (`temperatures.cpuC`); null when unknown or from older agents. */
    val cpuTemperatureC: Double? = null,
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
            load5 = json.optDoubleOrNull("load5"),
            load15 = json.optDoubleOrNull("load15"),
            cpuCount = json.optDoubleOrNull("cpuCount")?.toInt(),
            swapPercent = json.optDoubleOrNull("swapPercent"),
            swapTotalBytes = json.optLongOrNull("swapTotalBytes"),
            networkErrors = json.optLongOrNull("networkErrors"),
            addresses = json.optStringList("addresses").take(4),
            hostname = json.optNullable("hostname"),
            osVersion = json.optNullable("osVersion")?.trim()?.takeIf(String::isNotEmpty),
            gpus = parseGpus(json),
            cpuTemperatureC = json.optJSONObject("temperatures")?.optDoubleOrNull("cpuC"),
        )

        private fun parseGpus(json: JSONObject): List<FleetGpu> {
            val array = json.optJSONArray("gpus") ?: return emptyList()
            return (0 until array.length()).mapNotNull { array.optJSONObject(it) }
                .mapNotNull { runCatching { FleetGpu.from(it) }.getOrNull() }
                .take(16)
                .sortedBy { it.index }
        }
    }
}

/** One graphics card of a device; each number null when unknown (INF-14). */
data class FleetGpu(
    val index: Int,
    val name: String?,
    /** nvidia, amd, intel, apple or other. */
    val vendor: String?,
    /** 0..100. */
    val utilization: Double?,
    val memoryUsedMb: Double?,
    val memoryTotalMb: Double?,
    val temperatureC: Double?,
    val powerW: Double?,
) {
    companion object {
        fun from(json: JSONObject) = FleetGpu(
            index = json.optDoubleOrNull("index")?.toInt() ?: 0,
            name = json.optNullable("name")?.trim()?.takeIf(String::isNotEmpty),
            vendor = json.optNullable("vendor"),
            utilization = json.optDoubleOrNull("utilization"),
            memoryUsedMb = json.optDoubleOrNull("memoryUsedMb"),
            memoryTotalMb = json.optDoubleOrNull("memoryTotalMb"),
            temperatureC = json.optDoubleOrNull("temperatureC"),
            powerW = json.optDoubleOrNull("powerW"),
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
    val update: UpdateProgress? = null,
    /** online, unresponsive (connected, the snapshot failed) or offline; derived for older gateways. */
    val status: FleetStatus = deriveFleetStatus(null, online, health != null),
    /** The last WebSocket ping round trip, ms. */
    val rttMs: Long? = null,
    /** When the device was last connected (ISO time). */
    val lastSeenAt: String? = null,
    /** A device with the WECOMMANDER agent, or a saved SSH server reached through a computer. */
    val kind: FleetKind = FleetKind.Agent,
    /** ssh only: the name of the computer whose WECOMMANDER app reaches the server. */
    val via: String? = null,
    /** The agent refuses a reused PID when ending a process; false on older agents, every ssh item and older gateways. */
    val canEndProcesses: Boolean = false,
    /** Yeniden başlat / Kapat may be offered (an agent that can, an SSH server not shared read-only); false on older gateways. */
    val canPower: Boolean = false,
    /** The restart or shutdown the gateway follows for this card; null: none to show. */
    val powerOperation: PowerOperation? = null,
    /** P6b: "ok" or "corrupt" (a corrupt journal blocks new high-risk actions); null: an older agent or an SSH server. */
    val operationJournal: String? = null,
    /** An old record of a machine that enrolled again: the newer record's id (docs/DEVICE_IDENTITY.md). */
    val supersededBy: String? = null,
    /** An update request waits for this device, offline for more than 10 minutes. */
    val updateOffline: Boolean = false,
    /** Agents: "online", "booted" (on, no one signed in: DevicePresence.kt) or "offline"; [status] stays Offline while booted. */
    val state: String = deviceState(online, null),
    /** The Windows helper's report while "booted" (null otherwise). */
    val presence: DevicePresence? = null,
) {
    val isSsh: Boolean get() = kind == FleetKind.Ssh
    val isBooted: Boolean get() = !isSsh && state == DEVICE_BOOTED

    companion object {
        fun from(json: JSONObject): FleetItem {
            val online = json.optBoolean("online")
            val health = json.optJSONObject("health")?.let(FleetHealth::from)
            return FleetItem(
                id = json.getString("id"),
                name = json.optString("name"),
                platform = json.optNullable("platform"),
                agentVersion = json.optNullable("agentVersion"),
                online = online,
                health = health,
                error = json.optNullable("error"),
                update = json.optJSONObject("update")?.let(UpdateProgress::from),
                status = deriveFleetStatus(json.optNullable("status"), online, health != null),
                rttMs = json.optLongOrNull("rttMs"),
                lastSeenAt = json.optNullable("lastSeenAt"),
                kind = FleetKind.parse(json.optNullable("kind")),
                via = json.optNullable("via")?.trim()?.takeIf(String::isNotEmpty),
                canEndProcesses = json.optBooleanOrNull("canEndProcesses") ?: false,
                canPower = json.optBooleanOrNull("canPower") ?: false,
                powerOperation = json.optJSONObject("powerOperation")?.let { runCatching { PowerOperation.from(it) }.getOrNull() },
                operationJournal = json.optNullable("operationJournal"),
                supersededBy = json.optNullable("supersededBy"),
                updateOffline = json.optBooleanOrNull("updateOffline") ?: false,
                state = deviceState(online, json.optNullable("state")),
                presence = json.optJSONObject("presence")?.let(::parsePresence),
            )
        }
    }
}

/** What a fleet item is; older gateways omit `kind`, so anything else is [Agent]. */
enum class FleetKind {
    Agent,
    Ssh,
    ;

    companion object {
        fun parse(value: String?): FleetKind = if (value.equals("ssh", ignoreCase = true)) Ssh else Agent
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

/** The non-blank strings of an array; empty when missing or not an array. */
fun JSONObject.optStringList(key: String): List<String> {
    val array = optJSONArray(key) ?: return emptyList()
    return (0 until array.length()).mapNotNull { (array.opt(it) as? String)?.trim()?.takeIf(String::isNotEmpty) }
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

/** A bar turns red (and a device is "Sorunlu" with an alert) from this percent. */
const val DANGER_PERCENT = 90.0

/** A bar turns amber from this percent. */
const val BAR_WARNING_PERCENT = 75.0

/** ≥ 90 % danger, ≥ 75 % warning, else normal. */
fun percentLevel(percent: Double?): Level = when {
    percent == null -> Level.Normal
    percent >= DANGER_PERCENT -> Level.Danger
    percent >= BAR_WARNING_PERCENT -> Level.Warning
    else -> Level.Normal
}

/** The bar's filled part, 0..1. */
fun barFraction(percent: Double?): Float = ((percent ?: 0.0) / 100.0).coerceIn(0.0, 1.0).toFloat()

// ---- remote agent update ----

/** Only admins and owners may start an update; an unknown role still shows the button (the server answers 403). */
fun canUpdateRole(role: String?): Boolean = role.isNullOrEmpty() || role == "admin" || role == "owner"

/**
 * The update button shows when the server knows a newer build and no update runs; after a
 * failed update it shows again ("Try again").
 */
fun showUpdateButton(device: Device, progress: UpdateProgress? = device.update): Boolean {
    return when {
        progress != null && progress.running -> false
        progress?.failed == true -> true
        else -> device.updateAvailable == true && device.updateRequestedAt == null
    }
}

/** What a device card shows on the right of the version (one control instead of a badge and a button). */
enum class UpdateButton {
    /** Unknown (update_available null), an update runs, or a request waits: nothing. */
    Hidden,
    /** "Güncelleme var": clickable for admins/owners, it starts the update. */
    Available,
    /** After a failed update whose newer build is not known for sure: "Tekrar dene". */
    Retry,
    /** "Güncel": muted, not clickable. */
    UpToDate,
}

/**
 * The single update control of a card or row. Always the server's update_available
 * (it knows the Mac build series), never a local comparison with latestAgentBuild.
 */
fun updateButton(device: Device?, progress: UpdateProgress? = device?.update): UpdateButton = when {
    device == null -> UpdateButton.Hidden
    progress != null && progress.running -> UpdateButton.Hidden
    progress == null && device.updateRequestedAt != null -> UpdateButton.Hidden
    device.updateAvailable == true -> UpdateButton.Available
    device.updateAvailable == false -> UpdateButton.UpToDate
    progress?.failed == true -> UpdateButton.Retry
    else -> UpdateButton.Hidden
}

/** "Update all": devices with an update that are online and have no update running. */
fun updatableDevices(devices: List<Device>): List<Device> = devices.filter { showUpdateButton(it) && it.online }

enum class UpdateOutcome { Requested, Started, NeedsRoot, Offline, Running, Forbidden, Failed }

/** The gateway's reply to POST /api/devices/{id}/update. */
fun updateOutcome(status: String?): UpdateOutcome = when (status) {
    "requested" -> UpdateOutcome.Requested
    "started" -> UpdateOutcome.Started
    else -> UpdateOutcome.Failed
}

fun updateOutcome(error: Api.Error): UpdateOutcome = when {
    error is Api.Error.Http && error.code == "needs_root" -> UpdateOutcome.NeedsRoot
    error is Api.Error.Http && error.code == "device_offline" -> UpdateOutcome.Offline
    error is Api.Error.Http && error.code == "update_running" -> UpdateOutcome.Running
    error is Api.Error.Http && (error.status == 403 || error.code == "forbidden" || error.code == "admin_role_required") ->
        UpdateOutcome.Forbidden
    else -> UpdateOutcome.Failed
}

/**
 * Why an update request failed, for the error message: "HTTP 422 · <code>", "HTTP 500",
 * a network error's text, else the exception's message or class.
 */
fun updateFailureReason(error: Throwable): String = when (error) {
    is Api.Error.Http -> if (error.code.isEmpty()) "HTTP ${error.status}" else "HTTP ${error.status} · ${error.code}"
    is Api.Error.Unauthorized -> "HTTP 401"
    else -> error.message?.takeIf { it.isNotBlank() } ?: error.javaClass.simpleName
}

/** A 2xx reply whose status the app does not know (neither "requested" nor "started"). */
fun unexpectedUpdateReply(status: String?): String = "HTTP 200 · status=${status ?: "null"}"

/** The result of one update request: the outcome and, for [UpdateOutcome.Failed], why. */
data class UpdateResult(val outcome: UpdateOutcome, val reason: String? = null)

/** The one command that gives a Linux agent root once, so later updates run from the apps. */
const val ROOT_INSTALL_COMMAND = "curl -fsSL https://wecommander.app/install.sh | sudo bash"

// ---- update progress (GET /api/devices and /api/fleet/health: "update") ----

data class UpdateProgress(
    /** waiting_app, starting, downloading, installing, restarting, done or failed. */
    val stage: String,
    val percent: Int?,
    val message: String?,
    val startedAt: String?,
    val updatedAt: String?,
    val fromVersion: String?,
    val toVersion: String?,
) {
    val done: Boolean get() = stage == "done"
    val failed: Boolean get() = stage == "failed"
    val running: Boolean get() = !done && !failed

    companion object {
        fun from(json: JSONObject) = UpdateProgress(
            stage = json.optNullable("stage") ?: "starting",
            percent = json.optDoubleOrNull("percent")?.toInt()?.coerceIn(0, 100),
            message = json.optNullable("message"),
            startedAt = json.optNullable("startedAt") ?: json.optNullable("started_at"),
            updatedAt = json.optNullable("updatedAt") ?: json.optNullable("updated_at"),
            fromVersion = json.optNullable("fromVersion") ?: json.optNullable("from_version"),
            toVersion = json.optNullable("toVersion") ?: json.optNullable("to_version"),
        )
    }
}

/** The bar's filled part, 0..1, or null for an indeterminate (animated) bar. */
fun progressFraction(progress: UpdateProgress): Float? = when {
    progress.done -> 1f
    progress.failed -> progress.percent?.let { it / 100f } ?: 1f
    else -> progress.percent?.let { (it / 100f).coerceIn(0f, 1f) }
}

/** The status line's texts in the person's language; %s / %d are filled in. */
data class ProgressTexts(
    val waitingApp: String,
    val starting: String,
    /** "Yeni sürüm indiriliyor…" — " %NN" is added when the percent is known. */
    val downloading: String,
    val installing: String,
    val restarting: String,
    /** "Güncellendi: %1$s → %2$s". */
    val done: String,
    /** Without versions. */
    val doneShort: String,
    val appNotResponding: String,
    val timeout: String,
    /** "Güncelleme başarısız: %1$s". */
    val failed: String,
)

fun updateStatusText(progress: UpdateProgress, texts: ProgressTexts): String {
    fun withPercent(text: String) = progress.percent?.let { "$text %$it" } ?: text
    return when (progress.stage) {
        "waiting_app" -> texts.waitingApp
        "starting" -> texts.starting
        "downloading" -> withPercent(texts.downloading)
        "installing" -> withPercent(texts.installing)
        "restarting" -> texts.restarting
        "done" -> if (progress.fromVersion != null && progress.toVersion != null) {
            texts.done.replace("%1\$s", progress.fromVersion).replace("%2\$s", progress.toVersion)
        } else {
            texts.doneShort
        }
        "failed" -> when (progress.message) {
            "app_not_responding" -> texts.appNotResponding
            "timeout" -> texts.timeout
            else -> texts.failed.replace("%1\$s", progress.message ?: "?")
        }
        else -> texts.starting
    }
}

/** Units of an elapsed time: "sa"/"dk"/"sn" or "h"/"min"/"s". */
data class ElapsedUnits(val hour: String, val minute: String, val second: String)

/** "45 sn", "1 dk 20 sn", "1 sa 5 dk". */
fun formatElapsed(millis: Long, units: ElapsedUnits): String {
    val s = (millis / 1000).coerceAtLeast(0)
    val hours = s / 3_600
    val minutes = (s % 3_600) / 60
    val seconds = s % 60
    return when {
        hours > 0 -> "$hours ${units.hour} $minutes ${units.minute}"
        minutes > 0 -> "$minutes ${units.minute} $seconds ${units.second}"
        else -> "$seconds ${units.second}"
    }
}

/** From the start to now while running, to the last report once finished. */
fun updateElapsedMillis(progress: UpdateProgress, nowMs: Long): Long? {
    val start = progress.startedAt?.let(::parseTime)?.takeIf { it > 0 } ?: return null
    val end = if (progress.running) nowMs else progress.updatedAt?.let(::parseTime)?.takeIf { it > 0 } ?: nowMs
    return (end - start).coerceAtLeast(0)
}

/** The fresher of the two sources (fleet health is polled more often). */
fun latestProgress(a: UpdateProgress?, b: UpdateProgress?): UpdateProgress? {
    if (a == null) return b
    if (b == null) return a
    val ta = a.updatedAt?.let(::parseTime) ?: 0L
    val tb = b.updatedAt?.let(::parseTime) ?: 0L
    return if (tb > ta) b else a
}

// ---- long offline and old records (docs/DEVICE_IDENTITY.md) ----

/** No update progress is shown for a device offline longer than this. */
const val OFFLINE_UPDATE_MS = 10 * 60_000L

/** Not connected, and last seen (or never seen) more than [OFFLINE_UPDATE_MS] ago. */
fun offlineTooLong(online: Boolean, lastSeenAt: String?, nowMs: Long): Boolean {
    if (online) return false
    val seen = lastSeenAt?.let(::parseTime)?.takeIf { it > 0 } ?: return true
    return nowMs - seen > OFFLINE_UPDATE_MS
}

/** What a card says about its update. */
sealed interface CardUpdate {
    /** The usual version row and progress (the progress may be null). */
    data class Normal(val progress: UpdateProgress?) : CardUpdate
    /** "Çevrimdışı — güncelleme bağlanınca yapılacak", without a bar or a button. */
    data object OfflineWaiting : CardUpdate
    /** An old record: only "Bu cihaz yeniden kaydedilmiş — eski kayıt" and "Eski kaydı kaldır". */
    data object Superseded : CardUpdate
}

/**
 * Never a "waiting for the update" bar for an old record or a device offline for more than
 * 10 minutes (older gateways still send one): the gateway's updateOffline, or a running
 * stage on such a device, says it will happen when it connects.
 */
fun cardUpdate(
    supersededBy: String?,
    updateOffline: Boolean,
    progress: UpdateProgress?,
    online: Boolean,
    lastSeenAt: String?,
    nowMs: Long,
): CardUpdate {
    if (!supersededBy.isNullOrBlank()) return CardUpdate.Superseded
    val longOffline = offlineTooLong(online, lastSeenAt, nowMs)
    if (updateOffline || (longOffline && progress?.running == true)) return CardUpdate.OfflineWaiting
    return CardUpdate.Normal(progress)
}

/** How many devices are updating right now (for the İzleme header). */
fun runningUpdateCount(progress: Collection<UpdateProgress?>): Int = progress.count { it?.running == true }
