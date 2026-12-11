package app.wecommander.mobile

import org.json.JSONObject
import java.util.Locale

/**
 * Süreçler: the processes of one device (GET /api/devices/{id}/processes) and ending one
 * (POST …/processes/kill). The models, the parsing (tolerant of missing fields), sorting,
 * search and the small texts. Plain Kotlin (no Android types), covered by JVM unit tests.
 */

data class ProcessInfo(
    val pid: Long,
    val name: String,
    val exe: String?,
    /** Percent of the whole machine (0–100) over the agent's short sample; null when unknown (never a false 0). */
    val cpu: Double?,
    /** Bytes; null when unknown. */
    val memory: Long?,
    val user: String?,
    /** Unix seconds; null when unknown (then it cannot be ended: the server needs it). */
    val startTime: Long?,
) {
    /** The name shown: the name, else the executable's file name, else "PID n". */
    val label: String
        get() = name.ifBlank { exe?.substringAfterLast('/')?.substringAfterLast('\\')?.ifBlank { null } ?: "PID $pid" }

    /** Ending needs the start time the server checks against a reused PID. */
    val canKill: Boolean get() = startTime != null && startTime > 0 && pid >= 2

    companion object {
        /** null when the row has no usable pid. */
        fun from(json: JSONObject): ProcessInfo? {
            val pid = json.optLongOrNull("pid")?.takeIf { it >= 0 } ?: return null
            return ProcessInfo(
                pid = pid,
                name = json.optNullable("name")?.trim().orEmpty(),
                exe = json.optNullable("exe"),
                cpu = json.optDoubleOrNull("cpu")?.coerceAtLeast(0.0),
                memory = json.optLongOrNull("memory")?.takeIf { it >= 0 },
                user = json.optNullable("user"),
                startTime = json.optLongOrNull("startTime")?.takeIf { it > 0 },
            )
        }
    }
}

data class ProcessList(
    val items: List<ProcessInfo>,
    val cpuSampleMs: Long?,
    val observedAt: String?,
)

fun parseProcessList(json: JSONObject): ProcessList {
    val array = json.optJSONArray("items")
    val items = if (array == null) emptyList() else (0 until array.length()).mapNotNull { i ->
        array.optJSONObject(i)?.let { runCatching { ProcessInfo.from(it) }.getOrNull() }
    }
    return ProcessList(items, json.optLongOrNull("cpuSampleMs"), json.optNullable("observedAt"))
}

/** The kill request body: the exact row the person confirmed. */
fun processKillBody(process: ProcessInfo): JSONObject = JSONObject()
    .put("pid", process.pid)
    .put("startTime", process.startTime ?: 0L)
    .put("name", process.label.take(256))

enum class ProcessSort {
    /** Highest CPU first (the default). */
    Cpu,

    /** Most memory first. */
    Memory,

    /** A to Z. */
    Name,
    ;

    companion object {
        fun parse(value: String?): ProcessSort = entries.firstOrNull { it.name == value } ?: Cpu
    }
}

/** Unknown values go last; ties by name, then PID, so the order is stable between polls. */
fun sortProcesses(items: List<ProcessInfo>, sort: ProcessSort): List<ProcessInfo> {
    val byName = compareBy<ProcessInfo, String>(String.CASE_INSENSITIVE_ORDER) { it.label }.thenBy { it.pid }
    val comparator = when (sort) {
        ProcessSort.Cpu -> compareBy<ProcessInfo> { it.cpu == null }.thenByDescending { it.cpu ?: 0.0 }.then(byName)
        ProcessSort.Memory -> compareBy<ProcessInfo> { it.memory == null }.thenByDescending { it.memory ?: 0L }.then(byName)
        ProcessSort.Name -> byName
    }
    return items.sortedWith(comparator)
}

/** Case-insensitive substring of the name, the executable, the user or the PID; blank matches all. */
fun matchesProcess(process: ProcessInfo, query: String): Boolean {
    val q = query.trim()
    if (q.isEmpty()) return true
    return listOfNotNull(process.label, process.exe, process.user, process.pid.toString()).any { it.contains(q, ignoreCase = true) }
}

fun visibleProcesses(items: List<ProcessInfo>, sort: ProcessSort, query: String): List<ProcessInfo> =
    sortProcesses(items.filter { matchesProcess(it, query) }, sort)

/** "12.3%" under 10 shows one decimal ("0.4%"), from 10 none ("42%"); unknown is "–". */
fun formatCpu(cpu: Double?, locale: Locale = Locale.getDefault()): String = when {
    cpu == null || !cpu.isFinite() -> "–"
    cpu < 10 -> String.format(locale, "%.1f%%", cpu)
    else -> String.format(locale, "%.0f%%", cpu)
}

/** Human readable memory; unknown is "–". */
fun formatMemory(bytes: Long?, locale: Locale = Locale.getDefault()): String = bytes?.let { formatBytes(it, locale) } ?: "–"

/** "3 sa önce" from the start time (Unix seconds); null when unknown. */
fun formatStarted(startTime: Long?, nowMs: Long, texts: AgoTexts): String? =
    startTime?.takeIf { it > 0 }?.let { formatAgo(it * 1000, nowMs, texts) }

/** How a failed processes call is shown. */
enum class ProcessError {
    /** 409 device_offline. */
    Offline,

    /** 404 device_not_found. */
    NotFound,

    /** 403: listing needs viewer, ending needs admin. */
    Forbidden,

    /** 422 {ok:false,error}: the device refused or failed; the server's text is shown as is. */
    Device,

    /** Anything else (network, server). */
    Other,
}

fun processError(status: Int, code: String): ProcessError = when {
    status == 409 || code == "device_offline" -> ProcessError.Offline
    status == 404 && (code == "device_not_found" || code.isEmpty()) -> ProcessError.NotFound
    status == 403 -> ProcessError.Forbidden
    status == 422 && code.isNotBlank() -> ProcessError.Device
    else -> ProcessError.Other
}

/** The text of a failed call the device refused (422): the server's `message` when it has one, else its code. */
fun processErrorDetail(code: String, message: String?): String = message?.trim()?.takeIf { it.isNotEmpty() } ?: code

/**
 * Sonlandır is disabled when Süreçler was opened from an İzleme card whose agent cannot end a
 * process safely (it does not refuse a reused PID). Opened from elsewhere the buttons stay and
 * the server's 422 agent_update_required is shown instead.
 */
fun processKillBlocked(openedFromMonitor: Boolean, canEndProcesses: Boolean?): Boolean =
    openedFromMonitor && canEndProcesses != true
