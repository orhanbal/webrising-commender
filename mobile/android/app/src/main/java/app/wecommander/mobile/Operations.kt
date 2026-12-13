package app.wecommander.mobile

import org.json.JSONArray
import org.json.JSONObject

// İşlemler (V2 B03): every approval-gated high-risk action and its delivery state, from
// GET /api/operations and GET /api/operations/{id} (docs/OPERATION_STATE_MACHINE.md). Read-only:
// nothing here re-sends an operation. A retry of UNKNOWN or INTERRUPTED needs a new approval. The
// screen is OperationsScreen.kt.

object OperationState {
    const val APPROVED = "APPROVED"
    const val DISPATCHED = "DISPATCHED"
    const val ACCEPTED = "ACCEPTED"
    const val RUNNING = "RUNNING"
    const val SUCCEEDED = "SUCCEEDED"
    const val FAILED = "FAILED"
    const val INTERRUPTED = "INTERRUPTED"
    const val UNKNOWN = "UNKNOWN"
    const val NOT_EXECUTED_PROVEN = "NOT_EXECUTED_PROVEN"
    const val DENIED = "DENIED"

    val IN_PROGRESS = setOf(APPROVED, DISPATCHED, ACCEPTED, RUNNING)
    val FINAL = setOf(SUCCEEDED, FAILED, INTERRUPTED, NOT_EXECUTED_PROVEN, DENIED)
    val ATTENTION = setOf(UNKNOWN, INTERRUPTED)
}

/** The badge colour: green succeeded, red failed, orange may-have-run, grey did not run, blue in progress. */
enum class OperationTone { Success, Failed, Attention, NotRun, InProgress }

fun operationTone(state: String): OperationTone = when (state) {
    OperationState.SUCCEEDED -> OperationTone.Success
    OperationState.FAILED -> OperationTone.Failed
    OperationState.UNKNOWN, OperationState.INTERRUPTED -> OperationTone.Attention
    in OperationState.IN_PROGRESS -> OperationTone.InProgress
    // NOT_EXECUTED_PROVEN, DENIED and a state this app does not know yet.
    else -> OperationTone.NotRun
}

/** Tümü / Dikkat gerektiren (UNKNOWN + INTERRUPTED) / Süren / Biten. */
enum class OperationFilter { All, Attention, Running, Finished }

fun operationMatches(state: String, filter: OperationFilter): Boolean = when (filter) {
    OperationFilter.All -> true
    OperationFilter.Attention -> state in OperationState.ATTENTION
    // UNKNOWN is neither running nor final: it shows under Tümü and Dikkat gerektiren.
    OperationFilter.Running -> state in OperationState.IN_PROGRESS
    OperationFilter.Finished -> state in OperationState.FINAL
}

data class Operation(
    val id: String,
    /** A device uuid or an SSH target id (ssh-…); null when the device was removed. */
    val deviceId: String?,
    val deviceName: String?,
    /** "agent" or "ssh". */
    val targetKind: String,
    val actionKind: String,
    val summary: String,
    val state: String,
    val error: String?,
    val requestedBy: String,
    val createdAt: Long?,
    val updatedAt: Long?,
    val finishedAt: Long?,
    /** The detail's result, indented and bounded; null when absent (or not allowed for a viewer). */
    val result: String? = null,
    /** The detail's explanation of the state, from the server. */
    val message: String? = null,
) {
    val isSsh: Boolean get() = targetKind == "ssh"
    val tone: OperationTone get() = operationTone(state)
    val needsAttention: Boolean get() = state in OperationState.ATTENTION
}

data class OperationPage(val items: List<Operation>, val observedAt: Long?)

/** The result is shown up to this many characters (the server keeps at most 64 KiB). */
const val OPERATION_RESULT_MAX_CHARS = 64 * 1024

/** The list asks for this many of the newest operations; the filters apply to them. */
const val OPERATIONS_LIMIT = 200

/** INTERRUPTED counts on the badge for this long after its last change (UNKNOWN until reconciled). */
const val OPERATION_ATTENTION_KEEP_MS = 7L * 24 * 60 * 60 * 1000

private val DEVICE_FILTER_ID = Regex("^([0-9a-fA-F-]{36}|ssh-[0-9a-f]{24})$")
private val OPERATION_ID = Regex("^[0-9a-fA-F-]{36}$")

private fun JSONObject.str(key: String): String? = when (val v = opt(key)) {
    is String -> v
    is Number -> v.toString()
    else -> null
}

private fun JSONObject.time(key: String): Long? = str(key)?.let(::parseTime)?.takeIf { it > 0 }

/** "/api/operations?limit=200" with the device (a uuid or ssh-…) when given and valid. */
fun operationsPath(deviceId: String? = null, limit: Int = OPERATIONS_LIMIT): String {
    val path = "/api/operations?limit=" + limit.coerceIn(1, 200)
    val device = deviceId?.takeIf { DEVICE_FILTER_ID.matches(it) } ?: return path
    return "$path&deviceId=${device.lowercase()}"
}

/** "/api/operations/{id}"; null for an id the server would refuse. */
fun operationPath(id: String): String? = if (OPERATION_ID.matches(id)) "/api/operations/${id.lowercase()}" else null

/** The result as the detail shows it: JSON indented, a plain string as it is, cut at [max] characters. */
fun operationResultText(value: Any?, max: Int = OPERATION_RESULT_MAX_CHARS): String? {
    val text = when (value) {
        null, JSONObject.NULL -> return null
        is JSONObject -> value.toString(2)
        is JSONArray -> value.toString(2)
        is String -> value
        else -> value.toString()
    }
    return if (text.length > max) text.take(max) + "\n…" else text
}

fun parseOperation(json: JSONObject): Operation? {
    val id = json.str("id")?.takeIf { it.isNotEmpty() } ?: return null
    return Operation(
        id = id,
        deviceId = json.str("deviceId")?.takeIf { it.isNotEmpty() },
        deviceName = json.str("deviceName")?.takeIf { it.isNotEmpty() },
        targetKind = json.str("targetKind") ?: "agent",
        actionKind = json.str("actionKind").orEmpty(),
        summary = json.str("summary").orEmpty(),
        state = json.str("state").orEmpty(),
        error = json.str("error")?.takeIf { it.isNotEmpty() },
        requestedBy = json.str("requestedBy").orEmpty(),
        createdAt = json.time("createdAt"),
        updatedAt = json.time("updatedAt"),
        finishedAt = json.time("finishedAt"),
        result = if (json.has("result")) operationResultText(json.opt("result")) else null,
        message = json.str("message")?.takeIf { it.isNotEmpty() },
    )
}

/** GET /api/operations: newest first (the server's order, kept even if a reply is out of order). */
fun parseOperationPage(json: JSONObject): OperationPage {
    val array = json.optJSONArray("items")
    val items = if (array == null) emptyList() else (0 until array.length()).mapNotNull { i -> array.optJSONObject(i)?.let(::parseOperation) }
    return OperationPage(
        items.sortedWith(compareByDescending<Operation> { it.createdAt ?: 0L }.thenByDescending { it.id }),
        json.time("observedAt"),
    )
}

/** GET /api/operations/{id}: {item:{…, result?, message}}. */
fun parseOperationDetail(json: JSONObject): Operation? = json.optJSONObject("item")?.let(::parseOperation)

fun filterOperations(items: List<Operation>, filter: OperationFilter): List<Operation> =
    items.filter { operationMatches(it.state, filter) }

/**
 * The count on the Onaylar entry: UNKNOWN (until the gateway reconciles it) and INTERRUPTED of the
 * last [OPERATION_ATTENTION_KEEP_MS] (it is final, so an old one would keep the badge on forever).
 */
fun operationAttentionCount(items: List<Operation>, nowMs: Long): Int = items.count {
    it.state == OperationState.UNKNOWN ||
        (it.state == OperationState.INTERRUPTED && nowMs - (it.updatedAt ?: it.createdAt ?: 0L) <= OPERATION_ATTENTION_KEEP_MS)
}
