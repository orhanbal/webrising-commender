package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneId

/** Yeniden başlat / Kapat: who sees it, the typed name, the delay, the request body, the card's line and refusals. */
class MachinePowerTest {
    private fun item(canPower: Boolean = true, status: FleetStatus = FleetStatus.Online, kind: FleetKind = FleetKind.Agent, op: PowerOperation? = null) =
        FleetItem("d1", "web-1", "linux", "1.0", status != FleetStatus.Offline, null, null, status = status, kind = kind, canPower = canPower, powerOperation = op)

    @Test
    fun theTypedNameMustMatchExactly() {
        assertTrue(powerConfirmMatches("web-1", "web-1"))
        assertTrue(powerConfirmMatches("  web-1 ", "web-1"))
        assertFalse(powerConfirmMatches("Web-1", "web-1"))
        assertFalse(powerConfirmMatches("web-", "web-1"))
        assertFalse(powerConfirmMatches("", ""))
        assertFalse(powerConfirmMatches(null, "web-1"))
    }

    @Test
    fun theDelayIsAWholeNumberUpTo300() {
        assertEquals(5, parsePowerDelay(""))
        assertEquals(0, parsePowerDelay("0"))
        assertEquals(300, parsePowerDelay(" 300 "))
        assertNull(parsePowerDelay("301"))
        assertNull(parsePowerDelay("-1"))
        assertNull(parsePowerDelay("2.5"))
        assertNull(parsePowerDelay("abc"))
    }

    @Test
    fun onlyAdminsSeeItForMachinesThatCan() {
        assertTrue(showsPower(item(), "admin"))
        assertTrue(showsPower(item(), "owner"))
        assertFalse(showsPower(item(), "viewer"))
        assertFalse(showsPower(item(), "operator"))
        assertFalse(showsPower(item(canPower = false, kind = FleetKind.Ssh), "admin"))
        assertTrue(showsPower(item(kind = FleetKind.Ssh), "admin"))
        assertFalse(showsPower(item(status = FleetStatus.Offline), "admin"))
        assertFalse(showsPower(item(op = PowerOperation("o", "restart", "scheduled")), "admin"))
        assertTrue(showsPower(item(op = PowerOperation("o", "restart", "back")), "admin"))
    }

    @Test
    fun theRequestBodyCarriesTheTrimmedNameAndDelay() {
        val body = powerBody(PowerAction.Shutdown, " web-1 ", 30)
        assertEquals(setOf("action", "confirmName", "delaySeconds"), body.keys().asSequence().toSet())
        assertEquals("shutdown", body.getString("action"))
        assertEquals("web-1", body.getString("confirmName"))
        assertEquals(30, body.getInt("delaySeconds"))
        assertEquals(300, powerBody(PowerAction.Restart, "x", 999).getInt("delaySeconds"))
    }

    @Test
    fun theCardSaysWhereTheOperationIs() {
        val utc = ZoneId.of("UTC")
        assertNull(powerLine(null))
        assertEquals(PowerLine(R.string.power_restarting), powerLine(PowerOperation("o", "restart", "scheduled")))
        assertEquals(PowerLine(R.string.power_restarting), powerLine(PowerOperation("o", "restart", "went_down")))
        assertEquals(
            PowerLine(R.string.power_back_at, "12:03", back = true),
            powerLine(PowerOperation("o", "restart", "back", bootTime = "2026-12-12T12:03:10.000Z"), utc),
        )
        assertEquals(PowerLine(R.string.power_back, back = true), powerLine(PowerOperation("o", "restart", "back"), utc))
        assertEquals(PowerLine(R.string.power_timed_out, critical = true), powerLine(PowerOperation("o", "restart", "timed_out")))
        assertEquals(PowerLine(R.string.power_shut_down), powerLine(PowerOperation("o", "shutdown", "went_down")))
        assertEquals(PowerLine(R.string.power_not_shut_down, critical = true), powerLine(PowerOperation("o", "shutdown", "failed")))
        assertTrue(powerCritical(PowerOperation("o", "restart", "timed_out")))
    }

    @Test
    fun theFleetItemCarriesTheOperation() {
        val parsed = FleetItem.from(
            JSONObject("""{"id":"d1","name":"web-1","online":true,"canPower":true,"powerOperation":{"id":"op","action":"restart","state":"timed_out","delaySeconds":5}}"""),
        )
        assertTrue(parsed.canPower)
        assertEquals("timed_out", parsed.powerOperation?.state)
        assertEquals(5, parsed.powerOperation?.delaySeconds)
        val old = FleetItem.from(JSONObject("""{"id":"d1","name":"web-1","online":true}"""))
        assertFalse(old.canPower)
        assertNull(old.powerOperation)
    }

    @Test
    fun repliesAndRefusals() {
        assertEquals("scheduled", parsePowerReply(JSONObject("""{"ok":true,"operation":{"id":"op","action":"restart","state":"scheduled"}}"""))?.state)
        assertThrows(Api.Error.Http::class.java) { parsePowerReply(JSONObject("""{"ok":false,"error":"x"}""")) }
        assertEquals(R.string.power_error_mismatch, powerErrorRes(Api.Error.Http(422, "confirm_name_mismatch")))
        assertEquals(R.string.power_error_pending, powerErrorRes(Api.Error.Http(409, "power_pending")))
        assertEquals(R.string.power_error_readonly, powerErrorRes(Api.Error.Http(403, "readonly_preset", reason = "readonly_preset")))
        assertEquals(R.string.power_error_agent, powerErrorRes(Api.Error.Http(422, "agent_update_required")))
        assertNull(powerErrorRes(Api.Error.Http(422, "shutdown.exe başarısız")))
        val texts = AlertTexts("", "", "", "", "", "", "", restartFailed = "Didn't come back after a restart")
        assertEquals("Didn't come back after a restart", alertRuleText(AlertItem.from(JSONObject("""{"id":"a","rule":"restart_failed","severity":"critical","state":"open","openedAt":"2026-12-12T12:00:00Z"}"""))!!, texts))
    }
}
