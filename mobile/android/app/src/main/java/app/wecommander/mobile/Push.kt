package app.wecommander.mobile

import android.content.Context
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import kotlin.concurrent.thread

/**
 * Firebase Cloud Messaging, used only to wake the phone: a push holds an
 * approval id, never what the AI asked for. Off when the build has no
 * Firebase settings; the app then refreshes while it is open.
 */
object Push {
    val configured: Boolean
        get() = BuildConfig.FIREBASE_APP_ID.isNotEmpty() && BuildConfig.FIREBASE_API_KEY.isNotEmpty() &&
            BuildConfig.FIREBASE_PROJECT_ID.isNotEmpty() && BuildConfig.FIREBASE_SENDER_ID.isNotEmpty()

    fun start(context: Context) {
        if (!configured || FirebaseApp.getApps(context).isNotEmpty()) return
        FirebaseApp.initializeApp(
            context,
            FirebaseOptions.Builder()
                .setApplicationId(BuildConfig.FIREBASE_APP_ID)
                .setApiKey(BuildConfig.FIREBASE_API_KEY)
                .setProjectId(BuildConfig.FIREBASE_PROJECT_ID)
                .setGcmSenderId(BuildConfig.FIREBASE_SENDER_ID)
                .build(),
        )
    }

    /** After sign-in and on every start: make sure the server has this phone's current token. */
    fun register(context: Context) {
        if (!configured) return
        start(context)
        FirebaseMessaging.getInstance().isAutoInitEnabled = true
        FirebaseMessaging.getInstance().token.addOnSuccessListener { token -> send(context, token) }
    }

    fun send(context: Context, token: String) {
        val store = Store(context)
        val api = store.api() ?: return
        if (store.pushToken == token) return
        thread(name = "push-register") {
            runCatching { api.registerPush(token) }.onSuccess { store.pushToken = token }
        }
    }

    /** Fetches this phone's token and saves it on the server now (the test button). Off the main thread. */
    fun registerNow(context: Context): Boolean {
        if (!configured) return false
        start(context)
        val token = com.google.android.gms.tasks.Tasks.await(
            FirebaseMessaging.getInstance().token, 20, java.util.concurrent.TimeUnit.SECONDS,
        )
        val store = Store(context)
        val api = store.api() ?: return false
        api.registerPush(token)
        store.pushToken = token
        return true
    }

    fun forget(context: Context) {
        Store(context).pushToken = null
        if (configured && FirebaseApp.getApps(context).isNotEmpty()) {
            runCatching { FirebaseMessaging.getInstance().deleteToken() }
        }
    }
}
