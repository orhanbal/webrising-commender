package app.wecommander.mobile

import android.content.Context

/** A message for the person, in their language. */
fun errorText(context: Context, error: Throwable): String = when (error) {
    is Api.Error.Unauthorized -> context.getString(R.string.error_unauthorized)
    is Api.Error.Network -> context.getString(R.string.error_network)
    is Api.Error.Http -> when (error.code) {
        "reauthentication_failed" -> context.getString(R.string.error_password)
        "approval_request_expired" -> context.getString(R.string.error_expired)
        "approval_request_not_pending" -> context.getString(R.string.error_already_decided)
        "approval_request_not_found" -> context.getString(R.string.error_not_found)
        "approval_owner_only" -> context.getString(R.string.error_owner_only)
        "forbidden", "admin_role_required" -> context.getString(R.string.error_role)
        "rate_limited" -> context.getString(R.string.error_rate_limited)
        "" -> context.getString(R.string.error_server, error.status)
        else -> error.code.replace('_', ' ')
    }
    else -> error.message ?: error.javaClass.simpleName
}
