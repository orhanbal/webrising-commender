package app.wecommander.mobile

import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

// Yeniden başlat / Kapat (gateway/src/machine-power.ts):
//   POST /api/devices/{id}/power      { action, confirmName, delaySeconds } → { ok, operation, data }
//   POST /api/ssh-targets/{id}/power  (the same; read-only servers are refused)
// Admins and owners only; typing the exact name and the tap are the approval.
// The fleet items carry canPower and powerOperation.

enum class PowerAction(val wire: String) { Restart("restart"), Shutdown("shutdown") }

/** A restart or shutdown the gateway follows: scheduled, went_down, back, failed or timed_out. */
data class PowerOperation(
    val id: String,
    val action: String,
    val state: String,
    val delaySeconds: Int? = null,
    val backAt: String? = null,
    val bootTime: String? = null,
) {
    companion object {
        fun from(json: JSONObject): PowerOperation = PowerOperation(
            id = json.optString("id"),
            action = json.optString("action"),
            state = json.optString("state"),
            delaySeconds = json.optLongOrNull("delaySeconds")?.toInt(),
            backAt = json.optNullable("backAt"),
            bootTime = json.optNullable("bootTime"),
        )
    }
}

const val POWER_DEFAULT_DELAY = 5
const val POWER_MAX_DELAY = 300

/** Under way: the menu entries wait until it ends. */
fun powerPending(op: PowerOperation?): Boolean = op?.state == "scheduled" || op?.state == "went_down"

/** Red: a restart that did not come back, or a shutdown that did not happen. */
fun powerCritical(op: PowerOperation?): Boolean = op?.state == "timed_out" || op?.state == "failed"

/**
 * The menu entries: admins and owners, for an agent that can do it or an SSH
 * server not shared read-only (the gateway's canPower says both), while it can
 * be reached and nothing else is under way.
 */
fun showsPower(item: FleetItem, role: String?): Boolean =
    canUpdateRole(role) && item.canPower && item.status == FleetStatus.Online && !powerPending(item.powerOperation)

/** The typed name must be the record's name exactly (case-sensitive; spaces around it ignored). */
fun powerConfirmMatches(typed: String?, name: String?): Boolean {
    val expected = name?.trim().orEmpty()
    return expected.isNotEmpty() && typed?.trim().orEmpty() == expected
}

/** A delay field to seconds (0-300); empty is the default; null when not a whole number in range. */
fun parsePowerDelay(text: String?): Int? {
    val t = text?.trim().orEmpty()
    if (t.isEmpty()) return POWER_DEFAULT_DELAY
    if (!t.all { it in '0'..'9' } || t.length > 3) return null
    return t.toInt().takeIf { it <= POWER_MAX_DELAY }
}

fun powerBody(action: PowerAction, confirmName: String, delaySeconds: Int): JSONObject = JSONObject()
    .put("action", action.wire)
    .put("confirmName", confirmName.trim())
    .put("delaySeconds", delaySeconds.coerceIn(0, POWER_MAX_DELAY))

/** The card's line as a string resource and its argument (the boot clock), or null when there is nothing to say. */
data class PowerLine(val text: Int, val arg: String? = null, val critical: Boolean = false, val back: Boolean = false)

fun powerLine(op: PowerOperation?, zone: ZoneId = ZoneId.systemDefault()): PowerLine? {
    op ?: return null
    val shutdown = op.action == "shutdown"
    return when (op.state) {
        "scheduled" -> PowerLine(if (shutdown) R.string.power_shutting_down else R.string.power_restarting)
        "went_down" -> PowerLine(if (shutdown) R.string.power_shut_down else R.string.power_restarting)
        "back" -> powerClock(op.bootTime ?: op.backAt, zone)
            ?.let { PowerLine(R.string.power_back_at, it, back = true) } ?: PowerLine(R.string.power_back, back = true)
        "timed_out" -> PowerLine(R.string.power_timed_out, critical = true)
        "failed" -> PowerLine(if (shutdown) R.string.power_not_shut_down else R.string.power_not_back, critical = true)
        else -> null
    }
}

fun powerClock(iso: String?, zone: ZoneId): String? {
    if (iso.isNullOrEmpty()) return null
    val instant = runCatching { Instant.parse(iso) }.getOrNull() ?: return null
    return DateTimeFormatter.ofPattern("HH:mm").withZone(zone).format(instant)
}

/** The refusal's string resource, or null when the server's own words should be shown. */
fun powerErrorRes(error: Throwable): Int? {
    val http = error as? Api.Error.Http ?: return null
    return when (http.reason.ifEmpty { http.code }) {
        "confirm_name_mismatch" -> R.string.power_error_mismatch
        "power_pending" -> R.string.power_error_pending
        "agent_update_required" -> R.string.power_error_agent
        "readonly_preset" -> R.string.power_error_readonly
        "device_offline", "connector_offline" -> R.string.power_error_offline
        "forbidden" -> R.string.error_role
        else -> null
    }
}

/** The reply of POST …/power: the operation; {ok:false} is a failure with the machine's words. */
fun parsePowerReply(json: JSONObject): PowerOperation? {
    if (json.has("ok") && !json.optBoolean("ok", true)) throw Api.Error.Http(200, json.optString("error"))
    return json.optJSONObject("operation")?.let(PowerOperation::from)
}
