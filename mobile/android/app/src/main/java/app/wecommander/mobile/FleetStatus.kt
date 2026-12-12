package app.wecommander.mobile

import java.util.Locale

/**
 * İzleme: each device's status, the importance order of the cards, the filter chips and the
 * search box, and the small texts of a card. Plain Kotlin (no Android types), covered by
 * JVM unit tests.
 */

enum class FleetStatus {
    /** Connected and answered just now. */
    Online,

    /** Connected, but the health snapshot failed or timed out (FleetItem.error says why). */
    Unresponsive,

    /** Not connected. */
    Offline,
}

/**
 * The server's `status`; older gateways omit it, so it is derived as
 * `online ? (health ? online : unresponsive) : offline`.
 */
fun deriveFleetStatus(raw: String?, online: Boolean, hasHealth: Boolean): FleetStatus = when (raw) {
    "online" -> FleetStatus.Online
    "unresponsive" -> FleetStatus.Unresponsive
    "offline" -> FleetStatus.Offline
    else -> when {
        !online -> FleetStatus.Offline
        hasHealth -> FleetStatus.Online
        else -> FleetStatus.Unresponsive
    }
}

/** From this percent of cpu, memory, disk or swap an online device is "Sorunlu" with a warning. */
const val FLEET_WARNING_PERCENT = 80.0

/** The importance of a card; the cards are shown in this order. */
enum class FleetGroup {
    /** Unresponsive, or online with cpu, memory or disk ≥ [DANGER_PERCENT]. */
    Alert,

    /** Online with any of cpu / memory / disk / swap ≥ [FLEET_WARNING_PERCENT]. */
    Warning,

    /** Online and healthy (or no numbers yet). */
    Healthy,

    /** Not connected. */
    Offline,
}

private fun atLeast(threshold: Double, vararg values: Double?) = values.any { it != null && it >= threshold }

fun fleetGroup(item: FleetItem): FleetGroup {
    val health = item.health
    return when (item.status) {
        FleetStatus.Offline -> FleetGroup.Offline
        FleetStatus.Unresponsive -> FleetGroup.Alert
        FleetStatus.Online -> when {
            health == null -> FleetGroup.Healthy
            atLeast(DANGER_PERCENT, health.cpuPercent, health.memoryPercent, health.diskPercent) -> FleetGroup.Alert
            atLeast(FLEET_WARNING_PERCENT, health.cpuPercent, health.memoryPercent, health.diskPercent, swapPercentShown(health)) ->
                FleetGroup.Warning
            else -> FleetGroup.Healthy
        }
    }
}

/** Most important first, then by name (case-insensitive), then by id so the order is stable. */
fun sortFleet(items: List<FleetItem>): List<FleetItem> = items.sortedWith(
    compareBy<FleetItem> { fleetGroup(it).ordinal }
        .thenBy(String.CASE_INSENSITIVE_ORDER) { it.name }
        .thenBy { it.id },
)

/** The chips at the top of the device list: Tümü / Sorunlu / Çevrimiçi / Çevrimdışı. */
enum class FleetFilter {
    All,

    /** Groups [FleetGroup.Alert] and [FleetGroup.Warning]. */
    Problems,

    /** Connected (answering or not). */
    Online,
    Offline,
    ;

    companion object {
        /** A stored chip; anything unknown is [All]. */
        fun parse(value: String?): FleetFilter = entries.firstOrNull { it.name == value } ?: All
    }
}

fun matchesFilter(item: FleetItem, filter: FleetFilter): Boolean = when (filter) {
    FleetFilter.All -> true
    FleetFilter.Problems -> fleetGroup(item).let { it == FleetGroup.Alert || it == FleetGroup.Warning }
    FleetFilter.Online -> item.status != FleetStatus.Offline
    FleetFilter.Offline -> item.status == FleetStatus.Offline
}

/** Case-insensitive substring of the name, the hostname, the OS version or any address; a blank query matches all. */
fun matchesSearch(item: FleetItem, query: String): Boolean {
    val q = query.trim()
    if (q.isEmpty()) return true
    val fields = listOfNotNull(item.name, item.health?.hostname, item.health?.osVersion) + (item.health?.addresses ?: emptyList())
    return fields.any { it.contains(q, ignoreCase = true) }
}

/** What the list shows: filtered, searched and sorted by importance. */
fun visibleFleet(items: List<FleetItem>, filter: FleetFilter, query: String): List<FleetItem> =
    sortFleet(items.filter { matchesFilter(it, filter) && matchesSearch(it, query) })

// ---- the texts of a card ----

/** Süreçler is for a connected agent only (never an SSH server; the server answers 409 for an offline agent). */
fun showsProcessesButton(item: FleetItem): Boolean = !item.isSsh && item.status != FleetStatus.Offline

/**
 * Konteynerler and Servisler: a connected agent (as Süreçler), or a shared SSH server whose computer
 * is online (offline: the server would answer 409 connector_offline).
 */
fun showsHostButtons(item: FleetItem): Boolean = showsProcessesButton(item) || (item.isSsh && item.status != FleetStatus.Offline)

/**
 * Terminal on a shared SSH server's card: admins and owners, while the server is online and not
 * shared read-only (the gateway's canPower is false for a read-only share, and on older gateways).
 * Dosyalar is always offered on an "ssh" card (a read-only share browses and reads only).
 */
fun showsSshTerminal(item: FleetItem, role: String?): Boolean =
    item.isSsh && canUpdateRole(role) && item.canPower && item.status == FleetStatus.Online

/** Network speed comes from an agent's counters; an SSH server has none (nothing is shown, never 0). */
fun tracksNetworkRate(item: FleetItem): Boolean = !item.isSsh && item.online && item.health != null

/** The swap percent, only when the device has swap (total > 0). */
fun swapPercentShown(health: FleetHealth): Double? =
    health.swapPercent?.takeIf { (health.swapTotalBytes ?: 0L) > 0L }

/** "0.52 / 0.61 / 0.70"; null on Windows or when the 5 and 15 minute loads are unknown. */
fun formatLoadTriple(health: FleetHealth, platform: String?, locale: Locale = Locale.getDefault()): String? {
    if (platform.equals("windows", ignoreCase = true)) return null
    val one = health.load1 ?: return null
    val five = health.load5 ?: return null
    val fifteen = health.load15 ?: return null
    return listOf(one, five, fifteen).joinToString(" / ") { formatLoad(it, locale) }
}

/** Network errors only when there are some. */
fun networkErrorsShown(health: FleetHealth): Long? = health.networkErrors?.takeIf { it > 0 }

/** "5 dk önce" etc.; each template has one %d. */
data class AgoTexts(val justNow: String, val minutes: String, val hours: String, val days: String)

/** "az önce" under a minute, then minutes, hours and days ago; null for an unknown time. */
fun formatAgo(thenMs: Long?, nowMs: Long, texts: AgoTexts): String? {
    if (thenMs == null || thenMs <= 0) return null
    val seconds = ((nowMs - thenMs) / 1000).coerceAtLeast(0)
    return when {
        seconds < 60 -> texts.justNow
        seconds < 3_600 -> texts.minutes.replace("%d", (seconds / 60).toString())
        seconds < 86_400 -> texts.hours.replace("%d", (seconds / 3_600).toString())
        else -> texts.days.replace("%d", (seconds / 86_400).toString())
    }
}

/** The error of an unresponsive device, short: "timeout" is shown by its own text; others cut to [max]. */
fun shortError(error: String?, max: Int = 60): String? {
    val text = error?.trim()?.lineSequence()?.firstOrNull()?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    return if (text.length <= max) text else text.take(max - 1).trimEnd() + "…"
}

// ---- GPUs and temperatures (INF-14) ----

/** A GPU this hot is orange on the card (the gpu_temp_high rule's warning level). */
const val GPU_TEMP_WARNING_C = 85.0

/** A GPU this hot is red on the card (the gpu_temp_high rule's critical level). */
const val GPU_TEMP_DANGER_C = 95.0

/** A CPU this hot is orange on the card (the cpu_temp_high rule's level). */
const val CPU_TEMP_WARNING_C = 90.0

/** A card shows this many GPUs, then "+N". */
const val SHOWN_GPUS = 2

/** Orange from 85 °C, red from 95 °C. */
fun gpuTempLevel(celsius: Double?): Level = when {
    celsius == null || celsius.isNaN() -> Level.Normal
    celsius >= GPU_TEMP_DANGER_C -> Level.Danger
    celsius >= GPU_TEMP_WARNING_C -> Level.Warning
    else -> Level.Normal
}

/** Orange from 90 °C. */
fun cpuTempLevel(celsius: Double?): Level =
    if (celsius != null && !celsius.isNaN() && celsius >= CPU_TEMP_WARNING_C) Level.Warning else Level.Normal

/** "72 °C" (rounded); null when unknown. */
fun formatTemperature(celsius: Double?): String? =
    celsius?.takeIf { it.isFinite() }?.let { "${Math.round(it)} °C" }

/** Megabytes as gigabytes with one decimal ("8.0", the language's decimal mark). */
fun formatGigabytes(megabytes: Double, locale: Locale = Locale.getDefault()): String =
    String.format(locale, "%.1f", megabytes.coerceAtLeast(0.0) / 1024.0)

/** VRAM: "3.2 / 8.0 GB", the total alone as "8.0 GB", null when neither is known. */
fun formatVram(usedMb: Double?, totalMb: Double?, locale: Locale = Locale.getDefault()): String? = when {
    usedMb != null && totalMb != null -> "${formatGigabytes(usedMb, locale)} / ${formatGigabytes(totalMb, locale)} GB"
    totalMb != null -> "${formatGigabytes(totalMb, locale)} GB"
    usedMb != null -> "${formatGigabytes(usedMb, locale)} GB"
    else -> null
}

private val GPU_NAME_NOISE = listOf(
    "(R)", "(TM)", "®", "™", "Corporation", "NVIDIA", "GeForce", "Advanced Micro Devices, Inc.", "AMD", "Intel", "[", "]",
)

/** "NVIDIA GeForce RTX 4090" is "RTX 4090": without the maker's words and trademarks, at most 24 characters; "GPU 0" when unknown. */
fun gpuShortName(gpu: FleetGpu): String {
    var name = gpu.name.orEmpty()
    GPU_NAME_NOISE.forEach { name = name.replace(it, " ", ignoreCase = true) }
    name = name.split(' ').filter(String::isNotEmpty).joinToString(" ")
    if (name.isEmpty()) return "GPU ${gpu.index}"
    return if (name.length > 24) name.take(23).trimEnd() + "…" else name
}

/** "RTX 4090 · 45% · 3.2 / 24.0 GB": name, use and VRAM, each when known (the temperature is shown on its own, coloured). */
fun gpuSummary(gpu: FleetGpu, locale: Locale = Locale.getDefault()): String = listOfNotNull(
    gpuShortName(gpu),
    gpu.utilization?.takeIf { !it.isNaN() }?.let { formatPercent(it.coerceIn(0.0, 100.0)) },
    formatVram(gpu.memoryUsedMb, gpu.memoryTotalMb, locale),
).joinToString(" · ")

/** The GPUs a card shows (at most [SHOWN_GPUS], by index) and how many more there are; none when offline. */
fun shownGpus(item: FleetItem): Pair<List<FleetGpu>, Int> {
    val health = item.health
    if (item.status == FleetStatus.Offline || health == null) return emptyList<FleetGpu>() to 0
    return shownGpus(health)
}

/** The GPUs of a health sample a card shows (at most [SHOWN_GPUS], by index) and how many more there are. */
fun shownGpus(health: FleetHealth): Pair<List<FleetGpu>, Int> {
    val sorted = health.gpus.sortedBy { it.index }
    return sorted.take(SHOWN_GPUS) to (sorted.size - SHOWN_GPUS).coerceAtLeast(0)
}

/** "+1" when more GPUs than shown; null otherwise. */
fun moreGpusText(more: Int): String? = if (more > 0) "+$more" else null
