package app.wecommander.mobile

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import kotlin.concurrent.thread

/** "Reddet" on a notification: refusing is always safe, so no extra check. */
class DenyReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val id = intent.getStringExtra(Notifications.EXTRA_ID) ?: return
        val api = Store(context).api() ?: return
        val pending = goAsync()
        thread(name = "deny") {
            val text = runCatching { api.decide(id, approve = false) }
                .fold({ context.getString(R.string.denied) }, { errorText(context, it) })
            Notifications.showResult(context, id, text)
            Events.changed()
            pending.finish()
        }
    }
}
