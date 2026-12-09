package app.wecommander.mobile

import android.app.Application
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow

class WecommanderApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Notifications.createChannels(this)
        Push.start(this)
    }
}

/** Something changed on the server (a push arrived, a notification was acted on): refresh now. */
object Events {
    private val flow = MutableSharedFlow<Unit>(extraBufferCapacity = 4)
    val refresh: SharedFlow<Unit> = flow
    fun changed() {
        flow.tryEmit(Unit)
    }
}
