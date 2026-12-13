package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Locale

class AlertsTest {
    private val now = parseTime("2026-12-12T12:00:00Z")

    private fun item(
        id: String,
        rule: String = "disk_full",
        severity: String = "critical",
        state: String = "open",
        openedAt: String = "2026-12-12T11:00:00Z",
        resolvedAt: String? = null,
        updatedAt: String = openedAt,
        value: Double? = 92.0,
        subject: String = "",
        deviceId: String? = "11111111-1111-1111-1111-111111111111",
        sshTargetId: String? = null,
    ) = AlertItem(
        id = id, deviceId = deviceId, sshTargetId = sshTargetId, targetName = "web-01", rule = rule, subject = subject,
        severity = severity, state = state, openedAt = parseTime(openedAt), acknowledgedAt = null, acknowledgedBy = null,
        resolvedAt = resolvedAt?.let(::parseTime), value = value, message = "disk %92 dolu", updatedAt = parseTime(updatedAt),
    )

    private val tr = AlertTexts(
        diskFull = "Disk %%%1\$s dolu", cpuHigh = "CPU %%%1\$s", memoryHigh = "Bellek %%%1\$s dolu", offline = "Çevrimdışı",
        serviceFailed = "Servis durdu: %1\$s", containerDown = "Konteyner durdu: %1\$s", zombies = "%1\$s zombi süreç",
    )
    private val en = AlertTexts(
        diskFull = "Disk %1\$s%% full", cpuHigh = "CPU at %1\$s%%", memoryHigh = "Memory %1\$s%% full", offline = "Offline",
        serviceFailed = "Service stopped: %1\$s", containerDown = "Container stopped: %1\$s", zombies = "%1\$s zombie processes",
    )

    @Test
    fun parsesAlertItemAndPage() {
        val page = parseAlertPage(
            JSONObject(
                """{"observedAt":"2026-12-12T12:00:00.000Z","items":[
                {"id":"aaaaaaaa-0000-0000-0000-000000000001","deviceId":null,"sshTargetId":"ssh-0123456789abcdef01234567",
                 "targetName":"db","rule":"service_failed","subject":"nginx.service","severity":"warning","state":"acknowledged",
                 "openedAt":"2026-12-12T10:00:00.000Z","acknowledgedAt":"2026-12-12T10:05:00.000Z","acknowledgedBy":"a@b.c",
                 "resolvedAt":null,"value":null,"message":"servis başarısız: nginx.service","updatedAt":"2026-12-12T10:05:00.000Z"},
                {"id":"aaaaaaaa-0000-0000-0000-000000000002","deviceId":"11111111-1111-1111-1111-111111111111","sshTargetId":null,
                 "targetName":"web","rule":"disk_full","subject":"","severity":"critical","state":"resolved",
                 "openedAt":"2026-12-12T09:00:00.000Z","acknowledgedAt":null,"acknowledgedBy":null,
                 "resolvedAt":"2026-12-12T11:00:00.000Z","value":91.6,"message":"disk %92 dolu","updatedAt":"2026-12-12T11:00:00.000Z"},
                {"rule":"cpu_high"}]}""",
            ),
        )
        assertEquals("2026-12-12T12:00:00.000Z", page.observedAt)
        assertEquals(2, page.items.size)
        val a = page.items[0]
        assertEquals("acknowledged", a.state)
        assertTrue(a.isOpen)
        assertFalse(a.isCritical)
        assertNull(a.value)
        assertEquals("a@b.c", a.acknowledgedBy)
        assertEquals(PermissionRef(PermissionKind.Ssh, "ssh-0123456789abcdef01234567"), a.ref)
        val b = page.items[1]
        assertFalse(b.isOpen)
        assertEquals(91.6, b.value!!, 0.0)
        assertEquals(parseTime("2026-12-12T11:00:00Z"), b.resolvedAt)
        assertEquals(PermissionKind.Device, b.ref!!.kind)
    }

    @Test
    fun ruleTextInBothLanguages() {
        assertEquals("Disk %92 dolu", alertRuleText(item("1"), tr, Locale.ROOT))
        assertEquals("Disk 92% full", alertRuleText(item("1"), en, Locale.ROOT))
        assertEquals("Disk %92 dolu", alertRuleText(item("1", value = 91.6), tr, Locale.ROOT))
        assertEquals("CPU %97", alertRuleText(item("1", rule = "cpu_high", value = 97.0), tr, Locale.ROOT))
        assertEquals("Bellek %95 dolu", alertRuleText(item("1", rule = "memory_high", value = 95.0), tr, Locale.ROOT))
        assertEquals("Çevrimdışı", alertRuleText(item("1", rule = "offline", value = null), tr, Locale.ROOT))
        assertEquals("Servis durdu: nginx.service", alertRuleText(item("1", rule = "service_failed", subject = "nginx.service", value = null), tr, Locale.ROOT))
        assertEquals("Konteyner durdu: web", alertRuleText(item("1", rule = "container_down", subject = "web", value = null), tr, Locale.ROOT))
        assertEquals("Container stopped: web", alertRuleText(item("1", rule = "container_down", subject = "web", value = null), en, Locale.ROOT))
        assertEquals("25 zombi süreç", alertRuleText(item("1", rule = "zombies", value = 25.0), tr, Locale.ROOT))
        // An unknown rule, or a missing value: the server's own text.
        assertEquals("Disk %92 dolu", alertRuleText(item("1", rule = "new_rule"), tr, Locale.ROOT))
        assertEquals("Disk %92 dolu", alertRuleText(item("1", value = null), en, Locale.ROOT))
    }

    @Test
    fun sortsOpenCriticalNewestThenRecentResolved() {
        val items = listOf(
            item("w-old", severity = "warning", openedAt = "2026-12-12T08:00:00Z"),
            item("c-old", openedAt = "2026-12-12T07:00:00Z"),
            item("w-new", severity = "warning", openedAt = "2026-12-12T11:30:00Z"),
            item("c-new", state = "acknowledged", openedAt = "2026-12-12T10:00:00Z"),
            item("r-early", state = "resolved", resolvedAt = "2026-12-12T09:00:00Z"),
            item("r-late", state = "resolved", resolvedAt = "2026-12-12T11:00:00Z"),
            item("r-gone", state = "resolved", openedAt = "2026-12-10T08:00:00Z", resolvedAt = "2026-12-11T10:00:00Z"),
        )
        assertEquals(
            listOf("c-new", "c-old", "w-new", "w-old", "r-late", "r-early"),
            sortAlerts(items, now).map { it.id },
        )
        assertEquals(4, openAlertCount(items))
    }

    @Test
    fun feedMergesDedupesAndReportsChanges() {
        val feed = AlertFeed()
        assertFalse(feed.loaded)
        val first = feed.apply(AlertPage(listOf(item("a"), item("b", severity = "warning")), "2026-12-12T11:59:00Z"), now, baseline = true)
        // What was open at start is not "new".
        assertTrue(first.opened.isEmpty())
        assertEquals("2026-12-12T11:59:00Z", feed.since)

        // The next poll repeats "a" (10 s overlap), resolves "b", and opens "c".
        val second = feed.apply(
            AlertPage(
                listOf(
                    item("a"),
                    item("b", severity = "warning", state = "resolved", resolvedAt = "2026-12-12T11:59:30Z", updatedAt = "2026-12-12T11:59:30Z"),
                    item("c", rule = "offline", openedAt = "2026-12-12T11:59:40Z"),
                ),
                "2026-12-12T12:00:00Z",
            ),
            now,
        )
        assertEquals(listOf("c"), second.opened.map { it.id })
        assertEquals(listOf("b"), second.resolved.map { it.id })
        assertEquals(listOf("c", "a", "b"), feed.items(now).map { it.id })
        assertEquals("2026-12-12T12:00:00Z", feed.since)

        // Seen again in the overlap: neither new nor resolved again; an older copy never wins.
        val third = feed.apply(
            AlertPage(
                listOf(
                    item("b", severity = "warning", state = "resolved", resolvedAt = "2026-12-12T11:59:30Z", updatedAt = "2026-12-12T11:59:30Z"),
                    item("c", rule = "offline", openedAt = "2026-12-12T11:59:40Z"),
                    item("b", severity = "warning", updatedAt = "2026-12-12T11:00:00Z"),
                ),
                "2026-12-12T12:00:30Z",
            ),
            now,
        )
        assertTrue(third.opened.isEmpty())
        assertTrue(third.resolved.isEmpty())
        assertEquals("resolved", feed.items(now).first { it.id == "b" }.state)

        // Resolved alerts age out after 24 hours.
        val later = now + ALERT_RESOLVED_KEEP_MS + 60_000
        feed.apply(AlertPage(emptyList(), null), later)
        assertFalse(feed.items(later).any { it.id == "b" })
        assertEquals("2026-12-12T12:00:30Z", feed.since)

        feed.reset()
        assertFalse(feed.loaded)
        assertTrue(feed.items(now).isEmpty())
    }

    @Test
    fun listPathAndSince() {
        assertEquals("/api/alerts?state=open&limit=500", alertListPath("open", null))
        assertEquals(
            "/api/alerts?state=all&since=2026-12-12T12%3A00%3A00Z&limit=500",
            alertListPath("all", "2026-12-12T12:00:00Z"),
        )
        assertEquals("2026-12-11T12:00:00Z", alertSince(now - ALERT_RESOLVED_KEEP_MS))
    }

    private val settingsJson = """{
        "rules":[
          {"rule":"disk_full","severity":"critical","kind":"percent","enabled":true,"threshold":90,"clearBelow":85,"samples":2,"source":"default"},
          {"rule":"service_failed","severity":"warning","kind":"state","enabled":false,"threshold":null,"clearBelow":null,"samples":1,"source":"workspace"}],
        "targets":[
          {"kind":"agent","deviceId":"11111111-1111-1111-1111-111111111111","sshTargetId":null,"name":"web-01",
           "rules":[{"rule":"disk_full","severity":"critical","kind":"percent","enabled":true,"threshold":95,"clearBelow":90,"samples":2,"source":"target"}],
           "mutedUntil":"2026-12-12T13:00:00.000Z"},
          {"kind":"ssh","deviceId":null,"sshTargetId":"ssh-0123456789abcdef01234567","name":"db","rules":[],"mutedUntil":null}],
        "mutes":[{"id":"bbbbbbbb-0000-0000-0000-000000000001","deviceId":"11111111-1111-1111-1111-111111111111","sshTargetId":null,
                  "targetName":"web-01","until":"2026-12-12T13:00:00.000Z","createdBy":"a@b.c"}],
        "workspaceMutedUntil":null,
        "preferences":{"push":true,"email":false,"minSeverity":"critical"},
        "canEdit":false}"""

    @Test
    fun parsesSettings() {
        val s = parseAlertSettings(JSONObject(settingsJson))
        assertEquals(2, s.rules.size)
        val disk = s.rules[0]
        assertEquals(90.0, disk.threshold!!, 0.0)
        assertEquals(2, disk.samples)
        assertTrue(disk.hasThreshold)
        assertEquals(60, disk.maxSamples)
        assertEquals(1..100, disk.thresholdRange)
        val svc = s.rules[1]
        assertFalse(svc.enabled)
        assertFalse(svc.hasThreshold)
        assertNull(svc.threshold)
        assertEquals(1, svc.maxSamples)
        assertEquals("workspace", svc.source)
        assertEquals(2, s.targets.size)
        assertTrue(s.targets[0].hasOverrides)
        assertEquals(PermissionRef(PermissionKind.Device, "11111111-1111-1111-1111-111111111111"), s.targets[0].ref)
        assertEquals(PermissionRef(PermissionKind.Ssh, "ssh-0123456789abcdef01234567"), s.targets[1].ref)
        assertEquals(parseTime("2026-12-12T13:00:00Z"), s.targets[0].mutedUntil)
        assertNull(s.targets[1].mutedUntil)
        assertEquals(1, s.mutes.size)
        assertFalse(s.mutes[0].isWorkspace)
        assertNull(s.workspaceMutedUntil)
        assertEquals(AlertPreferences(push = true, email = false, minSeverity = "critical"), s.preferences)
        assertFalse(s.canEdit)
    }

    @Test
    fun muteAndSeverityFilterNotifications() {
        val s = parseAlertSettings(JSONObject(settingsJson))
        val mutedDevice = item("1")
        val ssh = item("2", deviceId = null, sshTargetId = "ssh-0123456789abcdef01234567")
        val sshWarning = item("3", severity = "warning", deviceId = null, sshTargetId = "ssh-0123456789abcdef01234567")
        // web-01 is muted until 13:00; db is not.
        assertTrue(alertMuted(mutedDevice, s, now))
        assertFalse(alertNotifies(mutedDevice, s, now))
        assertFalse(alertMuted(mutedDevice, s, parseTime("2026-12-12T13:00:01Z")))
        assertTrue(alertNotifies(ssh, s, now))
        // minSeverity critical: warnings stay quiet.
        assertFalse(alertNotifies(sshWarning, s, now))
        // The whole workspace muted.
        val all = s.copy(workspaceMutedUntil = now + 60_000, preferences = AlertPreferences())
        assertFalse(alertNotifies(ssh, all, now))
        assertTrue(alertNotifies(sshWarning, all.copy(workspaceMutedUntil = null), now))
        // Phone notifications off.
        assertFalse(alertNotifies(ssh, s.copy(preferences = AlertPreferences(push = false)), now))
        // Settings not loaded yet: notify.
        assertTrue(alertNotifies(sshWarning, null, now))
    }

    @Test
    fun endpointCheckMutes() {
        val s = parseAlertSettings(
            JSONObject(
                """{"rules":[],"targets":[],"workspaceMutedUntil":null,"canEdit":true,"preferences":{},
                  "mutes":[{"id":"m1","deviceId":null,"sshTargetId":null,"endpointCheckId":"9999aaaa-0000-4000-8000-000000000001",
                            "targetName":"API sağlık","until":"2026-12-12T20:00:00.000Z","createdBy":"admin@example.test"}]}""",
            ),
        )
        val mute = s.mutes.single()
        assertTrue(mute.isEndpoint)
        assertFalse("a check's mute is not the workspace's", mute.isWorkspace)
        assertEquals("API sağlık", mute.targetName)
        val endpoint = item("9", rule = "endpoint_down", deviceId = null).copy(endpointCheckId = "9999AAAA-0000-4000-8000-000000000001")
        assertTrue(alertMuted(endpoint, s, now))
        assertFalse(alertNotifies(endpoint, s, now))
        assertFalse(alertMuted(endpoint.copy(endpointCheckId = "9999aaaa-0000-4000-8000-000000000002"), s, now))
        assertFalse("devices are not muted by a check's mute", alertMuted(item("10"), s, now))
        assertFalse(alertMuted(endpoint, s, parseTime("2026-12-12T20:00:01Z")))
        assertEquals(
            JSONObject("""{"endpointCheckId":"9999aaaa-0000-4000-8000-000000000001","minutes":480}""").toString(),
            endpointMuteBody("9999AAAA-0000-4000-8000-000000000001", 480).toString(),
        )
        assertEquals(ALERT_MUTE_MAX_MINUTES, endpointMuteBody("c", 999_999).getInt("minutes"))
    }

    @Test
    fun requestBodies() {
        val device = PermissionRef(PermissionKind.Device, "11111111-1111-1111-1111-11111111ABCD")
        val ssh = PermissionRef(PermissionKind.Ssh, "ssh-0123456789abcdef01234567")
        assertEquals(
            JSONObject("""{"rule":"disk_full","enabled":false}""").toString(),
            alertRuleBody(null, "disk_full", enabled = false).toString(),
        )
        val withThreshold = alertRuleBody(device, "cpu_high", threshold = 80.0, samples = 3)
        assertEquals("11111111-1111-1111-1111-11111111abcd", withThreshold.getString("deviceId"))
        assertEquals(80L, withThreshold.get("threshold"))
        assertEquals(3, withThreshold.getInt("samples"))
        assertFalse(withThreshold.has("enabled"))
        assertFalse(withThreshold.has("sshTargetId"))
        val reset = alertRuleResetBody(ssh, "zombies")
        assertEquals("ssh-0123456789abcdef01234567", reset.getString("sshTargetId"))
        assertEquals(true, reset.getBoolean("reset"))
        assertEquals("""{"minutes":60}""", alertMuteBody(null, 60).toString())
        assertEquals(480, alertMuteBody(device, 480).getInt("minutes"))
        assertEquals(ALERT_MUTE_MAX_MINUTES, alertMuteBody(ssh, 999_999).getInt("minutes"))
        assertEquals("""{"push":false}""", alertPreferencesBody(push = false).toString())
        val prefs = alertPreferencesBody(email = true, minSeverity = "critical")
        assertTrue(prefs.getBoolean("email"))
        assertEquals("critical", prefs.getString("minSeverity"))
        assertFalse(prefs.has("push"))
    }

    @Test
    fun customMuteAndFieldParsing() {
        assertEquals(90, customMuteMinutes("1,5"))
        assertEquals(120, customMuteMinutes(" 2 "))
        assertEquals(43_200, customMuteMinutes("720"))
        assertNull(customMuteMinutes("721"))
        assertNull(customMuteMinutes("0"))
        assertNull(customMuteMinutes("abc"))
        val disk = AlertRuleView("disk_full", "critical", "percent", true, 90.0, 85.0, 2, "default")
        val zombies = AlertRuleView("zombies", "warning", "count", true, 20.0, 10.0, 1, "default")
        assertEquals(95, parseThreshold("95", disk))
        assertEquals(95, parseThreshold("%95", disk))
        assertNull(parseThreshold("101", disk))
        assertEquals(500, parseThreshold("500", zombies))
        assertEquals(10, parseSamples("10", disk))
        assertNull(parseSamples("61", disk))
        assertNull(parseSamples("2", zombies))
    }

    @Test
    fun tapGoesToTheRelevantScreen() {
        assertEquals(AlertDestination.Services, alertDestination("service_failed"))
        assertEquals(AlertDestination.Containers, alertDestination("container_down"))
        assertEquals(AlertDestination.Monitor, alertDestination("disk_full"))
        assertEquals(AlertDestination.Monitor, alertDestination("offline"))
    }
}
