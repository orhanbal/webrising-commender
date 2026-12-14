package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** docs/DEVICE_PRESENCE.md: "booted" reads as on, no one signed in, with the helper's numbers. */
class DevicePresenceTest {
    private val now = parseTime("2026-12-14T12:37:00Z")
    private val booted = """
        {"id":"a","name":"PC","online":false,"status":"offline","state":"booted",
         "presence":{"at":"2026-12-14T12:36:30.000Z","bootedAt":"2026-12-14T11:54:00.000Z",
           "metrics":{"cpuPercent":7.5,"memUsedBytes":4000000000,"memTotalBytes":16000000000,
             "disks":[{"mount":"C:\\","usedBytes":120000000000,"totalBytes":500000000000},{"mount":"D:\\","usedBytes":900,"totalBytes":1000}]}}}
    """.trimIndent()
    private val texts = PresenceTexts(
        booted = { "Açılış: $it" }, cpu = { "CPU %$it" }, memory = { "Bellek %$it" }, disk = { "Disk %$it" },
    )
    private val ago = AgoTexts("az önce", "%d dk önce", "%d sa önce", "%d gün önce")

    @Test
    fun stateIsDerivedForOlderGatewaysAndConnectedWins() {
        assertEquals(DEVICE_ONLINE, deviceState(true, null))
        assertEquals(DEVICE_OFFLINE, deviceState(false, null))
        assertEquals(DEVICE_BOOTED, deviceState(false, "booted"))
        assertEquals(DEVICE_ONLINE, deviceState(true, "booted"))
        assertEquals(DEVICE_OFFLINE, deviceState(false, "later-state"))
    }

    @Test
    fun deviceReadsStateAndPresence() {
        val device = Device.from(JSONObject(booted))
        assertTrue(device.isBooted)
        assertEquals("2026-12-14T11:54:00.000Z", device.presence?.bootedAt)
        val m = device.presence?.metrics!!
        assertEquals(7.5, m.cpuPercent!!, 0.0)
        assertEquals(25.0, m.memoryPercent!!, 0.001)
        assertEquals("D:\\" to 90.0, m.fullestDisk)
        val old = Device.from(JSONObject("""{"id":"b","name":"Old","online":false}"""))
        assertFalse(old.isBooted)
        assertNull(old.presence)
        assertEquals(DEVICE_OFFLINE, old.state)
    }

    @Test
    fun fleetItemStaysOfflineForOlderLogicButIsBooted() {
        val item = FleetItem.from(JSONObject(booted))
        assertEquals(FleetStatus.Offline, item.status)
        assertTrue(item.isBooted)
        assertEquals(FleetGroup.Offline, fleetGroup(item))
        val ssh = FleetItem.from(JSONObject("""{"id":"s","name":"web","kind":"ssh","online":false,"state":"booted"}"""))
        assertFalse(ssh.isBooted)
    }

    @Test
    fun summaryShowsBootTimeCpuMemoryAndTheFullestDisk() {
        val presence = Device.from(JSONObject(booted)).presence
        assertEquals("Açılış: 43 dk önce · CPU %8 · Bellek %25 · Disk %90 (D:\\)", presenceSummary(presence, now, texts, ago))
        assertEquals("", presenceSummary(null, now, texts, ago))
        assertEquals("", presenceSummary(DevicePresence(null, null, null), now, texts, ago))
    }
}
