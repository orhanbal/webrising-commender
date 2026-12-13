package app.wecommander.mobile

import org.json.JSONArray
import org.json.JSONObject

// Öneriler (P6b, INF-23): multi-step fixes an AI proposed, from GET /api/remediations and
// GET /api/remediations/{id} (docs/REMEDIATION.md). Nothing runs until a person approves the
// exact steps in the app: Onayla sends back the stepsHash of the detail on screen, whatever
// the device's trust level. Reject and cancel are here too. The screen is RemediationsScreen.kt.

object RemediationState {
    const val PROPOSED = "PROPOSED"
    const val APPROVED = "APPROVED"
    const val REJECTED = "REJECTED"
    const val EXPIRED = "EXPIRED"
    const val CANCELLED = "CANCELLED"
    const val RUNNING = "RUNNING"
    const val VERIFYING = "VERIFYING"
    const val SUCCEEDED = "SUCCEEDED"
    const val FAILED = "FAILED"
    const val PARTIAL = "PARTIAL"
    const val VERIFY_FAILED = "VERIFY_FAILED"

    /** A step that never ran because an earlier one stopped the run. */
    const val SKIPPED = "SKIPPED"

    val IN_PROGRESS = setOf(APPROVED, RUNNING, VERIFYING)
    val FINAL = setOf(REJECTED, EXPIRED, CANCELLED, SUCCEEDED, FAILED, PARTIAL, VERIFY_FAILED)
}

/** Tümü / Onay bekleyen / Süren / Biten. */
enum class RemediationFilter { All, Pending, Running, Finished }

fun remediationMatches(state: String, filter: RemediationFilter): Boolean = when (filter) {
    RemediationFilter.All -> true
    RemediationFilter.Pending -> state == RemediationState.PROPOSED
    RemediationFilter.Running -> state in RemediationState.IN_PROGRESS
    RemediationFilter.Finished -> state in RemediationState.FINAL
}

/** Orange waits for the person (or ran partly), red failed, green succeeded, blue in progress, grey did not run. */
fun remediationTone(state: String): OperationTone = when (state) {
    RemediationState.SUCCEEDED -> OperationTone.Success
    RemediationState.FAILED, RemediationState.VERIFY_FAILED -> OperationTone.Failed
    RemediationState.PROPOSED, RemediationState.PARTIAL -> OperationTone.Attention
    in RemediationState.IN_PROGRESS -> OperationTone.InProgress
    else -> OperationTone.NotRun
}

/** A step's badge: the operation states, and grey for SKIPPED. */
fun remediationStepTone(state: String): OperationTone =
    if (state == RemediationState.SKIPPED) OperationTone.NotRun else operationTone(state)

data class RemediationStepResult(val state: String, val operationId: String?, val error: String?, val runId: String?)

data class RemediationStep(
    val tool: String,
    /** "key" to "value" in the server's order (a string as it is, anything else as compact JSON). */
    val args: List<Pair<String, String>>,
    val why: String,
    val risk: String,
    val result: RemediationStepResult?,
) {
    /** The operation may have run (UNKNOWN / INTERRUPTED). */
    val uncertain: Boolean get() = result?.state in OperationState.ATTENTION
}

data class RemediationCheckResult(val ok: Boolean, val observed: String)

data class RemediationCheck(
    val kind: String,
    val args: List<Pair<String, String>>,
    val expect: String,
    val result: RemediationCheckResult?,
)

data class Remediation(
    val id: String,
    val deviceId: String?,
    val deviceName: String?,
    val targetKind: String,
    val alertId: String?,
    val title: String,
    val risk: String,
    val state: String,
    val createdBy: String,
    val createdAt: Long?,
    val expiresAt: Long?,
    val decidedBy: String?,
    val finishedAt: Long?,
    /** The detail's fields; [isDetail] false for a list item. */
    val isDetail: Boolean = false,
    val diagnosis: String = "",
    val steps: List<RemediationStep> = emptyList(),
    val verify: List<RemediationCheck> = emptyList(),
    val waitSeconds: Int? = null,
    /** sha256 of the steps on screen; Onayla sends it back unchanged. */
    val stepsHash: String? = null,
    val decidedAt: Long? = null,
    val decisionReason: String? = null,
    val startedAt: Long? = null,
    val updatedAt: Long? = null,
    val error: String? = null,
    val message: String? = null,
    /** The detail's canApprove: this person may approve (admin, in the app). An older server sends none: true. */
    val viewerCanApprove: Boolean = true,
) {
    val isSsh: Boolean get() = targetKind == "ssh"
    val tone: OperationTone get() = remediationTone(state)
    val anyStepUncertain: Boolean get() = steps.any { it.uncertain }
}

data class RemediationPage(
    val items: List<Remediation>,
    val pendingCount: Int,
    val observedAt: Long?,
    /** An admin or owner signed in here: Onayla is shown. Missing (an older server): true. */
    val canApprove: Boolean = true,
)

/** The list asks for this many of the newest proposals; the filters apply to them. */
const val REMEDIATIONS_LIMIT = 100

/** A reject reason is cut at this many characters (the server's limit). */
const val REMEDIATION_REASON_MAX = 500

private val REMEDIATION_ID = Regex("^[0-9a-fA-F-]{36}$")
private val REMEDIATION_DEVICE_ID = Regex("^([0-9a-fA-F-]{36}|ssh-[0-9a-f]{24})$")
private val STEPS_HASH = Regex("^[0-9a-f]{64}$")

private fun JSONObject.str(key: String): String? = when (val v = opt(key)) {
    is String -> v
    is Number -> v.toString()
    else -> null
}

private fun JSONObject.time(key: String): Long? = str(key)?.let(::parseTime)?.takeIf { it > 0 }

/** "/api/remediations?limit=100", with the device (a uuid or ssh-…) when given and valid (the device card's Öneriler). */
fun remediationsPath(deviceId: String? = null, limit: Int = REMEDIATIONS_LIMIT): String {
    val path = "/api/remediations?limit=" + limit.coerceIn(1, 200)
    val device = deviceId?.takeIf { REMEDIATION_DEVICE_ID.matches(it) } ?: return path
    return "$path&deviceId=${device.lowercase()}"
}

/** canApprove of the list and the detail: only an explicit false hides Onayla (an older server sends none). */
fun remediationCanApproveFlag(json: JSONObject): Boolean = json.opt("canApprove") != false

fun remediationPath(id: String): String? = if (REMEDIATION_ID.matches(id)) "/api/remediations/${id.lowercase()}" else null

/** approve, reject or cancel; null for an id or action the server would refuse. */
fun remediationActionPath(id: String, action: String): String? =
    if (action in setOf("approve", "reject", "cancel")) remediationPath(id)?.let { "$it/$action" } else null

/** "/api/devices/{id}/operation-journal/reset"; null for anything but a device uuid. */
fun journalResetPath(deviceId: String): String? =
    if (REMEDIATION_ID.matches(deviceId)) "/api/devices/${deviceId.lowercase()}/operation-journal/reset" else null

/** A value as one line: a string as it is, anything else as compact JSON. */
fun remediationValueText(value: Any?): String = when (value) {
    null, JSONObject.NULL -> "null"
    is String -> value
    else -> value.toString()
}

private fun argsOf(json: JSONObject?): List<Pair<String, String>> {
    if (json == null) return emptyList()
    val keys = json.keys()
    val out = ArrayList<Pair<String, String>>()
    while (keys.hasNext()) {
        val key = keys.next()
        out += key to remediationValueText(json.opt(key))
    }
    return out
}

/** "unit: nginx · action: restart". */
fun remediationArgsText(args: List<Pair<String, String>>): String = args.joinToString(" · ") { "${it.first}: ${it.second}" }

private fun objects(array: JSONArray?): List<JSONObject> =
    if (array == null) emptyList() else (0 until array.length()).mapNotNull { array.optJSONObject(it) }

fun parseRemediation(json: JSONObject): Remediation? {
    val id = json.str("id")?.takeIf { it.isNotEmpty() } ?: return null
    val base = Remediation(
        id = id,
        deviceId = json.str("deviceId")?.takeIf { it.isNotEmpty() },
        deviceName = json.str("deviceName")?.takeIf { it.isNotEmpty() },
        targetKind = json.str("targetKind") ?: "agent",
        alertId = json.str("alertId")?.takeIf { it.isNotEmpty() },
        title = json.str("title").orEmpty(),
        risk = json.str("risk").orEmpty(),
        state = json.str("state").orEmpty(),
        createdBy = json.str("createdBy").orEmpty(),
        createdAt = json.time("createdAt"),
        expiresAt = json.time("expiresAt"),
        decidedBy = json.str("decidedBy")?.takeIf { it.isNotEmpty() },
        finishedAt = json.time("finishedAt"),
    )
    val steps = json.optJSONArray("steps") ?: return base
    return base.copy(
        isDetail = true,
        diagnosis = json.str("diagnosis").orEmpty(),
        steps = objects(steps).map { s ->
            RemediationStep(
                tool = s.str("tool").orEmpty(),
                args = argsOf(s.optJSONObject("args")),
                why = s.str("why").orEmpty(),
                risk = s.str("risk").orEmpty(),
                result = s.optJSONObject("result")?.let { r ->
                    RemediationStepResult(
                        state = r.str("state").orEmpty(),
                        operationId = r.str("operationId")?.takeIf { it.isNotEmpty() },
                        error = r.str("error")?.takeIf { it.isNotEmpty() },
                        runId = r.str("runId")?.takeIf { it.isNotEmpty() },
                    )
                },
            )
        },
        verify = objects(json.optJSONArray("verify")).map { c ->
            RemediationCheck(
                kind = c.str("kind").orEmpty(),
                args = argsOf(c.optJSONObject("args")),
                expect = c.str("expect").orEmpty(),
                result = c.optJSONObject("result")?.let { r ->
                    RemediationCheckResult(ok = r.opt("ok") == true, observed = r.str("observed").orEmpty())
                },
            )
        },
        waitSeconds = (json.opt("waitSeconds") as? Number)?.toInt(),
        stepsHash = json.str("stepsHash")?.takeIf { it.isNotEmpty() },
        decidedAt = json.time("decidedAt"),
        decisionReason = json.str("decisionReason")?.takeIf { it.isNotEmpty() },
        startedAt = json.time("startedAt"),
        updatedAt = json.time("updatedAt"),
        error = json.str("error")?.takeIf { it.isNotEmpty() },
        message = json.str("message")?.takeIf { it.isNotEmpty() },
    )
}

/** GET /api/remediations: newest first, with the count of those waiting for a decision. */
fun parseRemediationPage(json: JSONObject): RemediationPage {
    val items = objects(json.optJSONArray("items")).mapNotNull(::parseRemediation)
        .sortedWith(compareByDescending<Remediation> { it.createdAt ?: 0L }.thenByDescending { it.id })
    val pending = (json.opt("pendingCount") as? Number)?.toInt() ?: items.count { it.state == RemediationState.PROPOSED }
    return RemediationPage(items, pending, json.time("observedAt"), remediationCanApproveFlag(json))
}

/** GET /api/remediations/{id} ({item:{…}, canApprove}) and the approve/reject/cancel replies ({item:{…}}). */
fun parseRemediationDetail(json: JSONObject): Remediation? =
    json.optJSONObject("item")?.let(::parseRemediation)?.copy(viewerCanApprove = remediationCanApproveFlag(json))

fun filterRemediations(items: List<Remediation>, filter: RemediationFilter): List<Remediation> =
    items.filter { remediationMatches(it.state, filter) }

/** Onayla: while it waits and has not expired, and only on the detail (it carries the hash of the steps shown). */
fun canApproveRemediation(item: Remediation, nowMs: Long): Boolean =
    item.viewerCanApprove && item.state == RemediationState.PROPOSED && item.isDetail && item.stepsHash?.let(STEPS_HASH::matches) == true &&
        (item.expiresAt == null || item.expiresAt > nowMs)

fun canRejectRemediation(item: Remediation, nowMs: Long): Boolean =
    item.state == RemediationState.PROPOSED && (item.expiresAt == null || item.expiresAt > nowMs)

/** İptal: before it starts or while it runs (the step in flight finishes; no later step starts). */
fun canCancelRemediation(item: Remediation): Boolean =
    item.state == RemediationState.APPROVED || item.state == RemediationState.RUNNING

/** {"stepsHash":"…"} of exactly the detail the person looked at; null without a valid one. */
fun remediationApproveBody(seen: Remediation): JSONObject? =
    seen.stepsHash?.takeIf(STEPS_HASH::matches)?.let { JSONObject().put("stepsHash", it) }

/** {} or {"reason":"…"} (trimmed, at most 500 characters). */
fun remediationRejectBody(reason: String?): JSONObject {
    val body = JSONObject()
    val text = reason?.trim().orEmpty()
    if (text.isNotEmpty()) body.put("reason", text.take(REMEDIATION_REASON_MAX))
    return body
}

/** P6b: a device's operation journal; "corrupt" blocks new high-risk actions until a person resets it. */
object OperationJournal {
    const val OK = "ok"
    const val CORRUPT = "corrupt"

    fun isCorrupt(state: String?): Boolean = state == CORRUPT
}
