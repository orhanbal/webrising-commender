package app.wecommander.mobile

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat

object Notifications {
    const val CHANNEL_APPROVALS = "approvals"
    const val CHANNEL_RESULTS = "results"
    const val CHANNEL_ALERTS = "alerts"
    /** On the intent that opens the app: which screen ([OPEN_ALERTS]). */
    const val EXTRA_OPEN = "open"
    const val OPEN_ALERTS = "alerts"
    /** "remediation:<id>": open Öneriler on that proposal's details. */
    const val OPEN_REMEDIATION = "remediation:"
    const val EXTRA_ID = "approvalId"
    const val EXTRA_APPROVE = "approve"

    fun createChannels(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_APPROVALS, context.getString(R.string.channel_approvals), NotificationManager.IMPORTANCE_HIGH).apply {
                description = context.getString(R.string.channel_approvals_help)
                enableVibration(true)
                lockscreenVisibility = android.app.Notification.VISIBILITY_PRIVATE
            },
        )
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_RESULTS, context.getString(R.string.channel_results), NotificationManager.IMPORTANCE_LOW),
        )
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ALERTS, context.getString(R.string.channel_alerts), NotificationManager.IMPORTANCE_HIGH).apply {
                description = context.getString(R.string.channel_alerts_help)
                lockscreenVisibility = android.app.Notification.VISIBILITY_PRIVATE
            },
        )
    }

    fun allowed(context: Context): Boolean =
        (Build.VERSION.SDK_INT < 33 ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) &&
            NotificationManagerCompat.from(context).areNotificationsEnabled()

    private fun notificationId(id: String) = id.hashCode()

    /**
     * One request: who asks, what exactly, and Approve / Deny. Approving opens
     * the fingerprint or face check first; on the lock screen the phone is
     * unlocked before either action runs.
     */
    fun showApproval(context: Context, approval: Approval, deviceName: String?) {
        if (!allowed(context)) return
        val place = approval.targetLabel ?: deviceName ?: context.getString(R.string.unknown_device)
        val title = "$place · ${kindLabel(context, approval.kind)}" +
            if (approval.runAsRoot) " · root" else ""
        val open = PendingIntent.getActivity(
            context, notificationId(approval.id),
            Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val approve = PendingIntent.getActivity(
            context, notificationId(approval.id) + 1,
            Intent(context, DecideActivity::class.java)
                .putExtra(EXTRA_ID, approval.id).putExtra(EXTRA_APPROVE, true)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val deny = PendingIntent.getBroadcast(
            context, notificationId(approval.id) + 2,
            Intent(context, DenyReceiver::class.java).putExtra(EXTRA_ID, approval.id),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val remaining = (approval.expiresAt - System.currentTimeMillis()).coerceAtLeast(1_000)
        val text = approval.summary.ifEmpty { kindLabel(context, approval.kind) }
        val notification = NotificationCompat.Builder(context, CHANNEL_APPROVALS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(
                NotificationCompat.Builder(context, CHANNEL_APPROVALS)
                    .setSmallIcon(R.drawable.ic_notification)
                    .setContentTitle(context.getString(R.string.notification_public_title))
                    .build(),
            )
            .setShowWhen(true)
            .setUsesChronometer(true)
            .setChronometerCountDown(true)
            .setWhen(approval.expiresAt)
            .setTimeoutAfter(remaining)
            .setAutoCancel(true)
            .setContentIntent(open)
            .addAction(
                NotificationCompat.Action.Builder(0, context.getString(R.string.approve), approve)
                    .setAuthenticationRequired(true).build(),
            )
            .addAction(
                NotificationCompat.Action.Builder(0, context.getString(R.string.deny), deny)
                    .setAuthenticationRequired(true).build(),
            )
            .build()
        try {
            NotificationManagerCompat.from(context).notify(approval.id, notificationId(approval.id), notification)
        } catch (_: SecurityException) {
        }
    }

    fun cancelApproval(context: Context, id: String) {
        NotificationManagerCompat.from(context).cancel(id, notificationId(id))
    }

    /** The test from Settings: arrives on the approvals channel, so it shows exactly as a request would. */
    fun showTest(context: Context) {
        if (!allowed(context)) return
        val open = PendingIntent.getActivity(
            context, 7,
            Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_APPROVALS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(context.getString(R.string.test_push_title))
            .setContentText(context.getString(R.string.test_push_body))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(open)
            .setAutoCancel(true)
            .setTimeoutAfter(60_000)
            .build()
        try {
            NotificationManagerCompat.from(context).notify("test", 7, notification)
        } catch (_: SecurityException) {
        }
    }

    /** Tapping an alert notification opens Alarmlar. */
    private fun openAlerts(context: Context, requestCode: Int): PendingIntent = PendingIntent.getActivity(
        context, requestCode,
        Intent(context, MainActivity::class.java)
            .putExtra(EXTRA_OPEN, OPEN_ALERTS)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    private fun alertTag(id: String) = "alert:$id"

    /**
     * One alert, read over the app's own connection: "web-01 · Disk %92 dolu", or "… düzeldi" once
     * it resolved (which replaces the open one).
     */
    fun showAlert(context: Context, item: AlertItem) {
        if (!allowed(context)) return
        val place = item.targetName.ifEmpty { context.getString(R.string.unknown_device) }
        val text = alertRuleText(item, alertTexts(context))
        val title = if (item.isOpen) {
            context.getString(if (item.isCritical) R.string.alert_notification_critical else R.string.alert_notification_warning, place)
        } else {
            context.getString(R.string.alert_notification_resolved, place)
        }
        val notification = NotificationCompat.Builder(context, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(text)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setPriority(if (item.isOpen) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(
                NotificationCompat.Builder(context, CHANNEL_ALERTS)
                    .setSmallIcon(R.drawable.ic_notification)
                    .setContentTitle(context.getString(R.string.alert_notification_public))
                    .build(),
            )
            .setWhen(if (item.isOpen) item.openedAt else (item.resolvedAt ?: System.currentTimeMillis()))
            .setShowWhen(true)
            .setAutoCancel(true)
            .setContentIntent(openAlerts(context, notificationId(item.id) + 3))
            .apply { if (!item.isOpen) setTimeoutAfter(6 * 60 * 60 * 1000L) }
            .build()
        try {
            NotificationManagerCompat.from(context).notify(alertTag(item.id), notificationId(item.id), notification)
        } catch (_: SecurityException) {
        }
    }

    /** Many alerts at once: only how many ("3 yeni alarm"). */
    fun showAlertDigest(context: Context, id: String, count: Int) {
        if (!allowed(context) || count <= 0) return
        val text = context.resources.getQuantityString(R.plurals.alert_digest, count, count)
        val notification = NotificationCompat.Builder(context, CHANNEL_ALERTS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(text)
            .setContentText(context.getString(R.string.alert_digest_help))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(openAlerts(context, notificationId(id) + 3))
            .build()
        try {
            NotificationManagerCompat.from(context).notify("alert-digest", 9, notification)
        } catch (_: SecurityException) {
        }
    }

    private fun remediationTag(id: String) = "remediation:$id"

    /**
     * An AI remediation proposal (P6b), read over the app's own connection: a new one waits for
     * the person's approval, or its run ended. A tap opens its details in Öneriler, where the
     * steps are shown before Onayla; the notification itself has no approve button.
     */
    fun showRemediation(context: Context, item: Remediation) {
        if (!allowed(context)) return
        val place = item.deviceName ?: context.getString(R.string.unknown_device)
        val title = when (item.state) {
            RemediationState.PROPOSED -> context.getString(R.string.remediations_notification_proposed, place)
            RemediationState.SUCCEEDED -> context.getString(R.string.remediations_notification_succeeded, place)
            RemediationState.FAILED, RemediationState.PARTIAL, RemediationState.VERIFY_FAILED ->
                context.getString(R.string.remediations_notification_failed, place)
            else -> return
        }
        val open = PendingIntent.getActivity(
            context, notificationId(item.id) + 5,
            Intent(context, MainActivity::class.java)
                .putExtra(EXTRA_OPEN, OPEN_REMEDIATION + item.id)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_APPROVALS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(item.title)
            .setStyle(NotificationCompat.BigTextStyle().bigText(item.title))
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setPriority(if (item.state == RemediationState.PROPOSED) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(
                NotificationCompat.Builder(context, CHANNEL_APPROVALS)
                    .setSmallIcon(R.drawable.ic_notification)
                    .setContentTitle(context.getString(R.string.remediations_notification_public))
                    .build(),
            )
            .setShowWhen(true)
            .setAutoCancel(true)
            .setContentIntent(open)
            .apply { item.expiresAt?.takeIf { item.state == RemediationState.PROPOSED }?.let { setTimeoutAfter((it - System.currentTimeMillis()).coerceAtLeast(1_000)) } }
            .build()
        try {
            NotificationManagerCompat.from(context).notify(remediationTag(item.id), notificationId(item.id), notification)
        } catch (_: SecurityException) {
        }
    }

    fun cancelRemediation(context: Context, id: String) {
        NotificationManagerCompat.from(context).cancel(remediationTag(id), notificationId(id))
    }

    private fun removalTag(id: String) = "device_removal:$id"

    /**
     * An AI proposal to remove an old, offline device record: a tap opens Öneriler, where the
     * device, its last connection and the AI's reason are shown before "Onayla ve kaldır".
     */
    fun showDeviceRemoval(context: Context, item: DeviceRemoval) {
        if (!allowed(context) || !item.pending) return
        val place = item.title ?: context.getString(R.string.unknown_device)
        val open = PendingIntent.getActivity(
            context, notificationId(item.id) + 6,
            Intent(context, MainActivity::class.java)
                // "remediation:" with no id: Öneriler's list, where the removal proposals are on top.
                .putExtra(EXTRA_OPEN, OPEN_REMEDIATION)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val notification = NotificationCompat.Builder(context, CHANNEL_APPROVALS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(context.getString(R.string.removals_notification_proposed, place))
            .setContentText(item.reason)
            .setStyle(NotificationCompat.BigTextStyle().bigText(item.reason))
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(
                NotificationCompat.Builder(context, CHANNEL_APPROVALS)
                    .setSmallIcon(R.drawable.ic_notification)
                    .setContentTitle(context.getString(R.string.removals_notification_public))
                    .build(),
            )
            .setShowWhen(true)
            .setAutoCancel(true)
            .setContentIntent(open)
            .apply { item.expiresAt?.let { setTimeoutAfter((it - System.currentTimeMillis()).coerceAtLeast(1_000)) } }
            .build()
        try {
            NotificationManagerCompat.from(context).notify(removalTag(item.id), notificationId(item.id), notification)
        } catch (_: SecurityException) {
        }
    }

    fun cancelDeviceRemoval(context: Context, id: String) {
        NotificationManagerCompat.from(context).cancel(removalTag(id), notificationId(id))
    }

    fun cancelAlert(context: Context, id: String) {
        NotificationManagerCompat.from(context).cancel(alertTag(id), notificationId(id))
    }

    /** A short result after deciding from a notification ("Onaylandı" / an error). */
    fun showResult(context: Context, id: String, text: String) {
        cancelApproval(context, id)
        if (!allowed(context)) return
        val notification = NotificationCompat.Builder(context, CHANNEL_RESULTS)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(text)
            .setTimeoutAfter(8_000)
            .setAutoCancel(true)
            .build()
        try {
            NotificationManagerCompat.from(context).notify("result:$id", notificationId(id), notification)
        } catch (_: SecurityException) {
        }
    }
}

/** The rule lines of Alarmlar, in the app's language. */
fun alertTexts(context: Context) = AlertTexts(
    diskFull = context.getString(R.string.alert_rule_disk_full),
    cpuHigh = context.getString(R.string.alert_rule_cpu_high),
    memoryHigh = context.getString(R.string.alert_rule_memory_high),
    offline = context.getString(R.string.alert_rule_offline),
    serviceFailed = context.getString(R.string.alert_rule_service_failed),
    containerDown = context.getString(R.string.alert_rule_container_down),
    zombies = context.getString(R.string.alert_rule_zombies),
    restartFailed = context.getString(R.string.alert_rule_restart_failed),
    endpointDown = context.getString(R.string.alert_rule_endpoint_down),
    endpointSlow = context.getString(R.string.alert_rule_endpoint_slow),
    tlsExpiry = context.getString(R.string.alert_rule_tls_expiry),
    tlsExpired = context.getString(R.string.alert_rule_tls_expired),
    gpuTempHigh = context.getString(R.string.alert_rule_gpu_temp_high),
    cpuTempHigh = context.getString(R.string.alert_rule_cpu_temp_high),
)

fun kindLabel(context: Context, kind: String): String {
    val res = when (kind) {
        "process_exec" -> R.string.kind_process_exec
        "process_kill" -> R.string.kind_process_kill
        "task_start" -> R.string.kind_task_start
        "task_cancel" -> R.string.kind_task_cancel
        "terminal_start" -> R.string.kind_terminal_start
        "terminal_input" -> R.string.kind_terminal_input
        "terminal_stop" -> R.string.kind_terminal_stop
        "fs_delete" -> R.string.kind_fs_delete
        "fs_move" -> R.string.kind_fs_move
        "fs_write" -> R.string.kind_fs_write
        "docker_container_action" -> R.string.kind_docker
        else -> if (kind.startsWith("scheduled_task_")) R.string.kind_scheduled_task else 0
    }
    return if (res == 0) kind.replace('_', ' ') else context.getString(res)
}
