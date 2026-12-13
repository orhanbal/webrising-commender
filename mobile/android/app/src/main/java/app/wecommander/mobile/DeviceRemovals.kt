package app.wecommander.mobile

import org.json.JSONObject

// AI device-removal proposals (docs/DEVICE_IDENTITY.md): the AI may only propose removing an old,
// offline device record; a person decides in Öneriler. "Onayla ve kaldır" needs an admin in the
// app (the server's canApprove), and the gateway refuses it with 409 device_online when the device
// connected again meanwhile. GET /api/device-removals, POST /api/device-removals/{id}/approve|reject.

object DeviceRemovalState {
    const val PROPOSED = "PROPOSED"
    const val REMOVED = "REMOVED"
    const val REJECTED = "REJECTED"
    const val EXPIRED = "EXPIRED"
}

data class DeviceRemoval(
    val id: String,
    val deviceId: String,
    val deviceName: String?,
    val hostname: String?,
    val platform: String?,
    val lastSeenAt: Long?,
    val online: Boolean,
    val reason: String,
    val createdBy: String,
    val state: String,
    val createdAt: Long?,
    val expiresAt: Long?,
    val decidedBy: String?,
    val decidedAt: Long?,
) {
    val pending: Boolean get() = state == DeviceRemovalState.PROPOSED

    /** The name a person knows the device by. */
    val title: String? get() = deviceName?.takeIf { it.isNotBlank() } ?: hostname?.takeIf { it.isNotBlank() }
}

data class DeviceRemovalPage(val items: List<DeviceRemoval>, val pendingCount: Int, val canApprove: Boolean) {
    /** The proposals that still wait for a decision (and have not expired on this clock). */
    fun pending(nowMs: Long): List<DeviceRemoval> =
        items.filter { it.pending && (it.expiresAt == null || it.expiresAt > nowMs) }
}

private val REMOVAL_ID = Regex("^[0-9a-fA-F-]{36}$")

private fun JSONObject.text(key: String): String? = if (isNull(key)) null else (opt(key) as? String)?.ifEmpty { null }

private fun JSONObject.millis(key: String): Long? = text(key)?.let(::parseTime)?.takeIf { it > 0 }

const val DEVICE_REMOVALS_PATH = "/api/device-removals"

/** "/api/device-removals/{id}"; null for anything but a uuid. */
fun deviceRemovalPath(id: String): String? = if (REMOVAL_ID.matches(id)) "$DEVICE_REMOVALS_PATH/${id.lowercase()}" else null

/** approve or reject; null for an id or action the server would refuse. */
fun deviceRemovalActionPath(id: String, action: String): String? =
    if (REMOVAL_ID.matches(id) && action in setOf("approve", "reject")) "$DEVICE_REMOVALS_PATH/${id.lowercase()}/$action" else null

fun parseDeviceRemoval(json: JSONObject): DeviceRemoval? {
    val id = json.text("id")?.takeIf { REMOVAL_ID.matches(it) } ?: return null
    val deviceId = json.text("deviceId") ?: return null
    return DeviceRemoval(
        id = id.lowercase(),
        deviceId = deviceId,
        deviceName = json.text("deviceName"),
        hostname = json.text("hostname"),
        platform = json.text("platform"),
        lastSeenAt = json.millis("lastSeenAt"),
        online = json.optBoolean("online", false),
        reason = json.text("reason") ?: "",
        createdBy = json.text("createdBy") ?: "",
        state = json.text("state") ?: "",
        createdAt = json.millis("createdAt"),
        expiresAt = json.millis("expiresAt"),
        decidedBy = json.text("decidedBy"),
        decidedAt = json.millis("decidedAt"),
    )
}

fun parseDeviceRemovalPage(json: JSONObject): DeviceRemovalPage {
    val array = json.optJSONArray("items")
    val items = if (array == null) emptyList() else (0 until array.length()).mapNotNull { i -> array.optJSONObject(i)?.let(::parseDeviceRemoval) }
    return DeviceRemovalPage(
        items = items,
        pendingCount = json.optInt("pendingCount", items.count { it.pending }).coerceAtLeast(0),
        canApprove = json.optBoolean("canApprove", false),
    )
}

/** The reject body: {reason} cut at the server's limit, or {} without one. */
fun deviceRemovalRejectBody(reason: String?): JSONObject {
    val text = reason?.trim().orEmpty().take(REMEDIATION_REASON_MAX)
    return if (text.isEmpty()) JSONObject() else JSONObject().put("reason", text)
}

/** The string resource for a refusal of Onayla / Reddet; 0 when the general text fits. */
fun deviceRemovalErrorRes(e: Throwable): Int {
    if (e !is Api.Error.Http) return 0
    return when (e.code) {
        "device_online" -> R.string.removals_error_online
        "removal_expired" -> R.string.removals_error_expired
        "removal_not_pending" -> R.string.removals_error_not_pending
        "removal_not_found" -> R.string.removals_error_not_found
        "human_approval_required" -> R.string.remediations_error_human
        "forbidden" -> R.string.removals_error_role
        else -> 0
    }
}

fun deviceRemovalErrorText(app: android.content.Context, e: Throwable): String {
    val res = deviceRemovalErrorRes(e)
    return if (res != 0) app.getString(res) else errorText(app, e)
}
