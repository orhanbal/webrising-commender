package app.wecommander.mobile

import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/** A wake-up from the server: read the request over our own connection, then notify. */
class PushService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        Push.send(this, token)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        if (message.data["type"] == "test") {
            Notifications.showTest(this)
            return
        }
        val id = message.data["id"] ?: return
        if (!Api.ID.matches(id)) return
        when (message.data["type"]) {
            "approval" -> {
                val api = Store(this).api() ?: return
                val approval = runCatching { api.approval(id) }.getOrNull()
                if (approval != null && approval.status == "pending" && approval.expiresAt > System.currentTimeMillis()) {
                    val device = runCatching { api.devices().firstOrNull { it.id == approval.deviceId }?.name }.getOrNull()
                    Notifications.showApproval(this, approval, device)
                }
                Events.changed()
            }
            "approval_decided" -> {
                Notifications.cancelApproval(this, id)
                Events.changed()
            }
            // An alert opened or resolved: the push holds only its id; read it over our own connection.
            "alert" -> {
                val api = Store(this).api() ?: return
                val item = runCatching { api.alert(id) }.getOrNull()
                if (item != null) Notifications.showAlert(this, item)
                Events.changed()
            }
            // An AI remediation proposal (P6b): only its id and state; read it over our own connection.
            "remediation" -> {
                val api = Store(this).api() ?: return
                val item = runCatching { api.remediation(id) }.getOrNull()
                if (item != null) when (item.state) {
                    RemediationState.PROPOSED, RemediationState.SUCCEEDED, RemediationState.FAILED,
                    RemediationState.PARTIAL, RemediationState.VERIFY_FAILED,
                    -> Notifications.showRemediation(this, item)
                    // Approved (it runs now), decided elsewhere, expired or cancelled: the waiting notification goes away.
                    else -> Notifications.cancelRemediation(this, id)
                }
                Events.changed()
            }
            // An AI proposal to remove an old, offline device: only its id and state; read it over our own connection.
            "device_removal" -> {
                val api = Store(this).api() ?: return
                val item = runCatching { api.deviceRemoval(id) }.getOrNull()
                if (item != null && item.pending) Notifications.showDeviceRemoval(this, item)
                else Notifications.cancelDeviceRemoval(this, id)
                Events.changed()
            }
            // Many at once: only how many.
            "alert_digest" -> {
                val count = message.data["count"]?.toIntOrNull() ?: return
                Notifications.showAlertDigest(this, id, count)
                Events.changed()
            }
        }
    }
}
