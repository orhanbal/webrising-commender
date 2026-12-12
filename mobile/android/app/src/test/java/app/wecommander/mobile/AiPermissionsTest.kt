package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneId
import java.util.Locale

class AiPermissionsTest {
    private val now = parseTime("2026-12-12T12:00:00Z")
    private val deviceId = "0f8e2a4c-1111-4222-8333-944455556666"
    private val sshId = "ssh-0123456789abcdef01234567"

    private fun device(
        trust: String = Trust.STANDARD, until: String? = null, root: Boolean = false, capable: Boolean = true,
        net: Boolean = true, power: Boolean = false,
    ) = PermissionSubject(
        ref = PermissionRef(PermissionKind.Device, deviceId), name = "web-1", trustLevel = trust, trustFullUntil = until,
        runAsRoot = root, rootCapable = capable, safetyNet = net, allowPower = power,
    )

    private fun draftOf(subject: PermissionSubject) = PermissionDraft.from(subject, now)

    @Test
    fun refsRoundTripAndBuildPaths() {
        val ssh = PermissionRef(PermissionKind.Ssh, sshId)
        assertEquals(ssh, PermissionRef.decode(ssh.encode()))
        val dev = PermissionRef(PermissionKind.Device, deviceId.uppercase())
        assertEquals(dev, PermissionRef.decode(dev.encode()))
        assertEquals("/api/devices/$deviceId", dev.basePath)
        assertEquals("/api/ssh-targets/$sshId", ssh.basePath)
        assertNull(PermissionRef(PermissionKind.Ssh, "ssh-../x").basePath)
        assertNull(PermissionRef(PermissionKind.Device, "nope").basePath)
        assertNull(PermissionRef.decode(null))
        assertNull(PermissionRef.decode("other:1"))
    }

    @Test
    fun fleetItemsOpenTheirKind() {
        val ssh = FleetItem(sshId, "db", null, null, true, null, null, kind = FleetKind.Ssh)
        assertEquals(PermissionRef(PermissionKind.Ssh, sshId), PermissionRef.of(ssh))
        val agent = FleetItem(deviceId, "web", null, null, true, null, null)
        assertEquals(PermissionKind.Device, PermissionRef.of(agent).kind)
    }

    @Test
    fun parsesSshTargetsWithDefaults() {
        val list = parseSshTargets(
            JSONObject(
                """{"items":[
                  {"target_id":"$sshId","name":"db","center_id":"c","center_name":"Laptop","online":true,"preset":"readonly",
                   "sudo":"sudoers","trust_level":"full","trust_full_until":"2026-12-13T00:00:00Z","run_as":"root",
                   "root_capable":true,"safety_net":false,"safety_net_allow_power":true},
                  {"target_id":"ssh-ffffffffffffffffffffffff","name":"x","preset":"approval","sudo":"never"},
                  {"name":"no id"}
                ]}""",
            ),
        )
        assertEquals(2, list.size)
        val db = list[0]
        assertTrue(db.isSsh)
        assertEquals(Trust.FULL, db.trustLevel)
        assertTrue(db.runAsRoot)
        assertTrue(db.rootCapable)
        assertFalse(db.safetyNet)
        assertTrue(db.allowPower)
        assertEquals("readonly", db.preset)
        assertEquals("Laptop", db.centerName)
        val x = list[1]
        assertEquals(Trust.STANDARD, x.trustLevel)
        assertFalse(x.runAsRoot)
        assertFalse(x.rootCapable)
        assertTrue(x.safetyNet)
        assertFalse(x.allowPower)
    }

    @Test
    fun parsesDevicesPermissionFields() {
        val d = Device.from(
            JSONObject(
                """{"id":"$deviceId","name":"web","online":true,"trust_level":null,"run_as":"user","root_capable":true,
                   "safety_net_allow_power":true,"agent_root":true}""",
            ),
        )
        val subject = PermissionSubject.from(d)
        assertEquals(Trust.STANDARD, subject.trustLevel)
        assertTrue(subject.safetyNet)
        assertTrue(subject.allowPower)
        assertTrue(subject.showsRoot)
        assertFalse(subject.runAsRoot)
    }

    @Test
    fun parsesTheAllowlist() {
        val items = parseAllowlist(
            JSONObject("""{"items":[{"id":"a","pattern":"df -h","created_at":"2026-12-01T00:00:00Z"},{"id":"b"},{"pattern":"x"}]}"""),
        )
        assertEquals(listOf(AllowEntry("a", "df -h", "2026-12-01T00:00:00Z")), items)
    }

    @Test
    fun expiredFullTrustCountsAsStandard() {
        assertEquals(Trust.STANDARD, device(Trust.FULL, "2026-12-12T11:00:00Z").currentTrust(now))
        assertEquals(Trust.FULL, device(Trust.FULL, "2026-12-12T13:00:00Z").currentTrust(now))
        assertEquals(Trust.FULL, device(Trust.FULL, null).currentTrust(now))
    }

    @Test
    fun nothingChangedNeedsNothing() {
        val s = device()
        val plan = permissionPlan(s, draftOf(s), now)
        assertFalse(plan.changed)
        assertFalse(plan.needsPassword)
        assertFalse(canSavePermissions(plan, "", false))
        assertTrue(permissionRequests(s, draftOf(s), "", now).isEmpty())
    }

    @Test
    fun everyTrustRaiseNeedsThePassword() {
        val strict = device(Trust.STRICT)
        val plan = permissionPlan(strict, draftOf(strict).copy(trust = Trust.STANDARD), now)
        assertTrue(plan.sendTrust)
        assertTrue(plan.needsPassword)
        assertFalse(canSavePermissions(plan, "", false))
        assertTrue(canSavePermissions(plan, "pw", false))
        assertFalse(canSavePermissions(plan, "pw", true))

        val toFull = permissionPlan(device(), draftOf(device()).copy(trust = Trust.FULL), now)
        assertTrue(toFull.needsPassword)
        assertEquals(0, toFull.shownDuration)
    }

    @Test
    fun narrowingNeedsNoPassword() {
        val wide = device(Trust.FULL, root = true, net = false, power = true)
        val draft = draftOf(wide).copy(trust = Trust.STRICT, root = false, safetyNet = true, allowPower = false)
        val plan = permissionPlan(wide, draft, now)
        assertTrue(plan.changed)
        assertFalse(plan.needsPassword)
        assertTrue(canSavePermissions(plan, "", false))
        val calls = permissionRequests(wide, draft, "", now)
        assertEquals(3, calls.size)
        assertTrue(calls.none { it.widens || it.body.has("currentPassword") })
        assertEquals(JSONObject().put("level", "strict").toString(), calls[0].body.toString())
    }

    @Test
    fun reChoosingAFullDurationNeedsThePassword() {
        val full = device(Trust.FULL, "2026-12-12T13:00:00Z")
        val keep = permissionPlan(full, draftOf(full), now)
        assertNull(keep.shownDuration)
        assertFalse(keep.changed)
        val draft = draftOf(full).copy(durationIndex = 3)
        val plan = permissionPlan(full, draft, now)
        assertTrue(plan.sendTrust)
        assertTrue(plan.needsPassword)
        val call = permissionRequests(full, draft, "pw", now).single()
        assertEquals("PUT", call.method)
        assertEquals("/api/devices/$deviceId/trust", call.path)
        assertEquals("full", call.body.getString("level"))
        assertEquals(10080, call.body.getInt("minutes"))
        assertEquals("pw", call.body.getString("currentPassword"))
    }

    @Test
    fun noLimitOmitsMinutesAndWarns() {
        val s = device()
        val draft = draftOf(s).copy(trust = Trust.FULL, durationIndex = PERMISSION_DURATIONS.lastIndex)
        val plan = permissionPlan(s, draft, now)
        assertTrue(plan.noLimitChosen(draft))
        val call = permissionRequests(s, draft, "pw", now).single()
        assertFalse(call.body.has("minutes"))
        assertFalse(permissionPlan(s, draftOf(s).copy(trust = Trust.FULL), now).noLimitChosen(draftOf(s).copy(trust = Trust.FULL)))
    }

    @Test
    fun rootSafetyOffAndPowerOnWiden() {
        val s = device()
        assertTrue(permissionPlan(s, draftOf(s).copy(root = true), now).needsPassword)
        assertTrue(permissionPlan(s, draftOf(s).copy(safetyNet = false), now).needsPassword)
        assertTrue(permissionPlan(s, draftOf(s).copy(allowPower = true), now).needsPassword)
    }

    @Test
    fun widenedCallsGoLastAndAllCarryThePassword() {
        val s = device(Trust.STANDARD, root = true)
        // Root off (narrowing), safety net off (widening), trust to strict (narrowing).
        val draft = draftOf(s).copy(trust = Trust.STRICT, root = false, safetyNet = false)
        val calls = permissionRequests(s, draft, "pw", now)
        assertEquals(listOf("/trust", "/run-as", "/safety-net"), calls.map { it.path.substringAfterLast('/').let { p -> "/$p" } })
        assertEquals(listOf(false, false, true), calls.map { it.widens })
        assertTrue(calls.all { it.body.getString("currentPassword") == "pw" })
        assertEquals("user", calls[1].body.getString("runAs"))
        assertFalse(calls[2].body.getBoolean("enabled"))
        assertFalse(calls[2].body.getBoolean("allowPower"))
    }

    @Test
    fun sshRequestsUseTheTargetPath() {
        val ssh = device().copy(ref = PermissionRef(PermissionKind.Ssh, sshId))
        val calls = permissionRequests(ssh, draftOf(ssh).copy(root = true), "pw", now)
        assertEquals("/api/ssh-targets/$sshId/run-as", calls.single().path)
        assertEquals("root", calls.single().body.getString("runAs"))
    }

    @Test
    fun allowlistNeedsAPatternAndThePassword() {
        assertFalse(canAddAllowlist("  ", "pw", false))
        assertFalse(canAddAllowlist("df -h", "", false))
        assertFalse(canAddAllowlist("df -h", "pw", true))
        assertTrue(canAddAllowlist(" df -h ", "pw", false))
        assertNull(allowlistPattern("x".repeat(ALLOWLIST_PATTERN_MAX + 1)))
        val body = allowlistAddBody(" df -h ", "pw")
        assertEquals("df -h", body.getString("pattern"))
        assertEquals("pw", body.getString("currentPassword"))
    }

    @Test
    fun mapsErrors() {
        assertEquals(PermissionError.Password, permissionError(403, "reauthentication_failed"))
        assertEquals(PermissionError.Forbidden, permissionError(403, "forbidden"))
        assertEquals(PermissionError.PatternNotAllowed, permissionError(400, "pattern_not_allowed"))
        assertEquals(PermissionError.PatternExists, permissionError(409, "pattern_exists"))
        assertEquals(PermissionError.AllowlistFull, permissionError(409, "allowlist_full"))
        assertEquals(PermissionError.Other, permissionError(409, "device_not_root_capable"))
        assertEquals("Run this first", permissionErrorDetail("device_not_root_capable", " Run this first "))
        assertEquals("device_not_root_capable", permissionErrorDetail("device_not_root_capable", null))
        assertNull(permissionErrorDetail("", ""))
    }

    @Test
    fun formatsTheFullTrustEnd() {
        val text = formatFullUntil("2026-12-12T13:30:00Z", ZoneId.of("Europe/Istanbul"), Locale.forLanguageTag("tr"))
        assertTrue(text!!.contains("16:30"))
        assertNull(formatFullUntil(null))
        assertNull(formatFullUntil("garbage"))
    }
}
