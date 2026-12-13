package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** docs/DEVICE_IDENTITY.md: old records and long-offline devices never show a "waiting" bar. */
class DeviceIdentityTest {
    private val now = parseTime("2026-12-13T12:00:00Z")
    private fun ago(minutes: Long) = java.time.Instant.ofEpochMilli(now - minutes * 60_000).toString()
    private val waiting = UpdateProgress("waiting_app", 5, null, ago(60), ago(60), "1.0.2061", null)

    @Test
    fun offlineTooLongAfterTenMinutes() {
        assertFalse(offlineTooLong(true, null, now))
        assertFalse(offlineTooLong(false, ago(5), now))
        assertTrue(offlineTooLong(false, ago(11), now))
        assertTrue(offlineTooLong(false, null, now))
    }

    @Test
    fun oldRecordShowsOnlyTheSupersededNotice() {
        assertEquals(CardUpdate.Superseded, cardUpdate("new-id", true, waiting, false, ago(3 * 24 * 60), now))
    }

    @Test
    fun longOfflineDeviceSaysItWillUpdateWhenConnected() {
        // An older gateway still sends the running stage: the app hides it.
        assertEquals(CardUpdate.OfflineWaiting, cardUpdate(null, false, waiting, false, ago(30), now))
        // A newer gateway sends no progress and updateOffline.
        assertEquals(CardUpdate.OfflineWaiting, cardUpdate(null, true, null, false, ago(30), now))
        // Online, or offline only briefly: the progress as it is.
        assertEquals(CardUpdate.Normal(waiting), cardUpdate(null, false, waiting, true, ago(30), now))
        assertEquals(CardUpdate.Normal(waiting), cardUpdate(null, false, waiting, false, ago(2), now))
        // A failed update on a long-offline device is still shown.
        val failed = waiting.copy(stage = "failed", message = "timeout")
        assertEquals(CardUpdate.Normal(failed), cardUpdate(null, false, failed, false, ago(30), now))
        assertEquals(CardUpdate.Normal(null), cardUpdate(null, false, null, false, ago(30), now))
    }

    @Test
    fun parsesTheNewFields() {
        val device = Device.from(
            JSONObject(
                """{"id":"a","name":"PC","online":false,"last_seen_at":"2026-12-10T10:00:00Z",""" +
                    """"supersededBy":"b","updateOffline":true}""",
            ),
        )
        assertEquals("b", device.supersededBy)
        assertTrue(device.updateOffline)
        assertEquals("2026-12-10T10:00:00Z", device.lastSeenAt)
        val older = Device.from(JSONObject("""{"id":"a","name":"PC","supersededBy":null}"""))
        assertNull(older.supersededBy)
        assertFalse(older.updateOffline)
        val item = FleetItem.from(JSONObject("""{"id":"a","name":"PC","online":false,"supersededBy":"b","updateOffline":true}"""))
        assertEquals("b", item.supersededBy)
        assertTrue(item.updateOffline)
    }
}
