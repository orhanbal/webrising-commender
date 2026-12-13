package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DeviceRemovalsTest {
    private val list = """
        {"items":[
          {"id":"01939a6e-0000-7000-8000-000000000001","deviceId":"7b0c1d2e-0000-4000-8000-000000000001","deviceName":"venture",
           "hostname":"venture.local","platform":"macos","lastSeenAt":"2026-12-01T10:00:00.000Z","online":false,
           "reason":"Re-enrolled as a new record","createdBy":"mcp:Claude","state":"PROPOSED",
           "createdAt":"2026-12-13T10:00:00.000Z","expiresAt":"2026-12-20T10:00:00.000Z","decidedBy":null,"decidedAt":null},
          {"id":"01939a6f-0000-7000-8000-000000000002","deviceId":"7b0c1d2e-0000-4000-8000-000000000002","deviceName":"",
           "hostname":"old-box","platform":"linux","lastSeenAt":null,"online":false,"reason":"gone","createdBy":"mcp:Claude",
           "state":"REMOVED","createdAt":"2026-12-12T10:00:00.000Z","expiresAt":"2026-12-19T10:00:00.000Z",
           "decidedBy":"owner@example.com","decidedAt":"2026-12-12T11:00:00.000Z"},
          {"id":"bad","deviceId":"x"}, {"id":"01939a70-0000-7000-8000-000000000003"}
        ],"pendingCount":1,"canApprove":true,"observedAt":"2026-12-13T12:00:00.000Z"}
    """.trimIndent()

    @Test
    fun parsesThePageAndSkipsBrokenItems() {
        val page = parseDeviceRemovalPage(JSONObject(list))
        assertEquals(2, page.items.size)
        assertEquals(1, page.pendingCount)
        assertTrue(page.canApprove)
        val first = page.items[0]
        assertEquals("venture", first.title)
        assertTrue(first.pending)
        assertEquals("Re-enrolled as a new record", first.reason)
        assertEquals(java.time.Instant.parse("2026-12-01T10:00:00Z").toEpochMilli(), first.lastSeenAt)
        // No name: the hostname.
        assertEquals("old-box", page.items[1].title)
        assertNull(page.items[1].lastSeenAt)
        assertFalse(page.items[1].pending)
    }

    @Test
    fun withoutCanApproveTheButtonIsHidden() {
        val page = parseDeviceRemovalPage(JSONObject("""{"items":[]}"""))
        assertFalse(page.canApprove)
        assertEquals(0, page.pendingCount)
    }

    @Test
    fun pendingLeavesOutExpiredAndDecided() {
        val page = parseDeviceRemovalPage(JSONObject(list))
        val before = java.time.Instant.parse("2026-12-14T00:00:00Z").toEpochMilli()
        val after = java.time.Instant.parse("2026-12-21T00:00:00Z").toEpochMilli()
        assertEquals(listOf("01939a6e-0000-7000-8000-000000000001"), page.pending(before).map { it.id })
        assertTrue(page.pending(after).isEmpty())
    }

    @Test
    fun actionPathsOnlyForUuidsAndKnownActions() {
        assertEquals(
            "/api/device-removals/01939a6e-0000-7000-8000-000000000001/approve",
            deviceRemovalActionPath("01939A6E-0000-7000-8000-000000000001", "approve"),
        )
        assertEquals("/api/device-removals/01939a6e-0000-7000-8000-000000000001", deviceRemovalPath("01939a6e-0000-7000-8000-000000000001"))
        assertNull(deviceRemovalActionPath("01939a6e-0000-7000-8000-000000000001", "cancel"))
        assertNull(deviceRemovalActionPath("../x", "approve"))
        assertNull(deviceRemovalPath("x"))
    }

    @Test
    fun rejectBodyTrimsAndCuts() {
        assertFalse(deviceRemovalRejectBody("  ").has("reason"))
        assertFalse(deviceRemovalRejectBody(null).has("reason"))
        assertEquals("no", deviceRemovalRejectBody(" no ").getString("reason"))
        assertEquals(REMEDIATION_REASON_MAX, deviceRemovalRejectBody("x".repeat(900)).getString("reason").length)
    }

    @Test
    fun deviceOnlineHasItsOwnText() {
        assertEquals(R.string.removals_error_online, deviceRemovalErrorRes(Api.Error.Http(409, "device_online")))
        assertEquals(R.string.removals_error_role, deviceRemovalErrorRes(Api.Error.Http(403, "forbidden")))
        assertEquals(R.string.remediations_error_human, deviceRemovalErrorRes(Api.Error.Http(403, "human_approval_required")))
        assertEquals(0, deviceRemovalErrorRes(Api.Error.Http(500, "")))
        assertEquals(0, deviceRemovalErrorRes(IllegalStateException()))
    }

    @Test
    fun appStoreIsRead() {
        assertTrue(Device.from(JSONObject("""{"id":"a","name":"iPhone","online":true,"app_store":true}""")).appStore)
        assertTrue(Device.from(JSONObject("""{"id":"a","name":"iPhone","online":true,"appStore":true}""")).appStore)
        assertFalse(Device.from(JSONObject("""{"id":"a","name":"Mac","online":true}""")).appStore)
    }
}
