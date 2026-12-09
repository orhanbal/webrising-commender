package app.wecommander.mobile

import android.os.Bundle
import android.widget.Toast
import androidx.fragment.app.FragmentActivity
import kotlin.concurrent.thread

/**
 * "Onayla" from a notification: an invisible screen that asks for the
 * fingerprint, face or screen lock, sends the decision and closes.
 */
class DecideActivity : FragmentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val id = intent.getStringExtra(Notifications.EXTRA_ID)
        val approve = intent.getBooleanExtra(Notifications.EXTRA_APPROVE, false)
        val api = Store(this).api()
        if (id == null || api == null || savedInstanceState != null) {
            finish()
            return
        }
        Biometric.confirm(this, getString(R.string.confirm_approve_title), getString(R.string.confirm_approve_subtitle)) { ok ->
            if (!ok) {
                finish()
                return@confirm
            }
            thread(name = "decide") {
                val text = runCatching { api.decide(id, approve) }
                    .fold({ getString(if (approve) R.string.approved else R.string.denied) }, { errorText(this, it) })
                Notifications.showResult(applicationContext, id, text)
                Events.changed()
                runOnUiThread {
                    Toast.makeText(applicationContext, text, Toast.LENGTH_SHORT).show()
                    finish()
                }
            }
        }
    }
}
