package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneId
import java.time.ZonedDateTime

class ApiTest {
    @Test
    fun summaryPrefersTerminalInputThenCommandThenPath() {
        assertEquals("echo hi⏎·x", summary(JSONObject("""{"kind":"terminal_input","sessionId":"s","dataBase64":"ZWNobyBoaQoHeA=="}""")))
        assertEquals("rm -rf build", summary(JSONObject("""{"kind":"process_exec","command":"rm -rf build","path":"/x"}""")))
        assertEquals("/tmp/a", summary(JSONObject("""{"kind":"fs_delete","path":"/tmp/a"}""")))
        assertEquals("pid 42", summary(JSONObject("""{"kind":"process_kill","pid":42}""")))
        assertEquals("", summary(JSONObject("""{"kind":"x"}""")))
    }

    @Test
    fun approvalsParseTheGatewayRows() {
        val approval = Approval.from(
            JSONObject(
                """{"id":"0f8fad5b-d9cb-469f-a165-70867728950e","device_id":"d1","action_kind":"process_exec",
                "action":{"kind":"process_exec","command":"systemctl restart nginx","runAs":"root"},
                "status":"pending","expires_at":"2026-12-09T12:10:00.000Z","created_at":"2026-12-09T12:00:00Z","target_label":null}""",
            ),
        )
        assertEquals("process_exec", approval.kind)
        assertEquals("systemctl restart nginx", approval.summary)
        assertTrue(approval.runAsRoot)
        assertNull(approval.targetLabel)
        assertEquals(java.time.Instant.parse("2026-12-09T12:10:00Z").toEpochMilli(), approval.expiresAt)
    }

    @Test
    fun devicesReadSnakeAndCamelCase() {
        val device = Device.from(JSONObject("""{"id":"a","name":"Mac","platform":"macos","online":true,"trust_level":"full","trust_full_until":null}"""))
        assertEquals("full", device.trustLevel)
        assertNull(device.trustFullUntil)
        assertNull(device.revokedAt)
    }

    @Test
    fun untilNineTomorrow() {
        val zone = ZoneId.of("Europe/Istanbul")
        assertEquals(60, minutesFor("morning", ZonedDateTime.of(2026, 12, 9, 8, 0, 0, 0, zone)))
        assertEquals(15 * 60, minutesFor("morning", ZonedDateTime.of(2026, 12, 9, 18, 0, 0, 0, zone)))
        assertEquals(30, minutesFor("30"))
        assertNull(minutesFor(""))
    }

    @Test
    fun onlyApprovalIdsAreAccepted() {
        assertTrue(Api.ID.matches("0f8fad5b-d9cb-469f-a165-70867728950e"))
        assertTrue(!Api.ID.matches("../../admin"))
    }
}
