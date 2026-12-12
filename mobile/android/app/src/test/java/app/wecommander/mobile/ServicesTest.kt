package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneId
import java.time.ZonedDateTime
import java.util.Locale

class ServicesTest {
    private fun unit(
        name: String,
        active: String = "active",
        sub: String = "running",
        file: String = "enabled",
        load: String = "loaded",
        description: String = "",
        protected: Boolean = false,
    ) = ServiceUnit(name, description, load, active, sub, file, null, null, null, null, protected)

    private val reply = """{
      "privilege": "sudo",
      "items": [
        {"unit":"nginx.service","description":"A high performance web server","loadState":"loaded","activeState":"active",
         "subState":"running","unitFileState":"enabled","mainPid":1234,"memoryBytes":10485760,"since":1765530000,"restarts":2,"protected":false},
        {"unit":"sshd.service","description":"OpenSSH Daemon","loadState":"loaded","activeState":"active","subState":"running",
         "unitFileState":"enabled","mainPid":99,"memoryBytes":null,"since":null,"restarts":null,"protected":true},
        {"unit":"backup.service","description":"Backup","loadState":"loaded","activeState":"failed","subState":"failed",
         "unitFileState":"disabled","mainPid":0,"memoryBytes":null,"since":1765520000,"restarts":0,"protected":false},
        {"description":"no unit"}
      ],
      "summary": {"total": 3, "running": 2, "failed": 1},
      "truncated": false,
      "observedAt": "2026-12-12T10:00:05.000Z"
    }"""

    @Test
    fun parsesTheServerReply() {
        val list = parseServiceList(JSONObject(reply))
        assertEquals("sudo", list.privilege)
        assertTrue(list.canChange)
        assertEquals(3, list.items.size) // the row without a unit is dropped
        val nginx = list.items[0]
        assertEquals("nginx", nginx.label)
        assertEquals("nginx.service", nginx.unit)
        assertEquals(1234L, nginx.mainPid)
        assertEquals(10485760L, nginx.memoryBytes)
        assertEquals(1765530000L, nginx.since)
        assertEquals(2, nginx.restarts)
        assertEquals(ServiceStatus.Running, nginx.status)
        assertTrue(list.items[1].protected)
        assertNull(list.items[1].memoryBytes)
        assertNull(list.items[2].mainPid) // 0 is no process
        assertEquals(ServiceSummary(3, 2, 1), list.summary)
        assertFalse(list.truncated)
    }

    @Test
    fun emptyPrivilegeMeansNoChanges() {
        val list = parseServiceList(JSONObject("""{"privilege":"","items":[]}"""))
        assertFalse(list.canChange)
        assertEquals(ServiceSummary(0, 0, 0), list.summary)
        val u = unit("a.service")
        assertTrue(serviceActions(u, isAdmin = true, privilege = "").isEmpty())
    }

    @Test
    fun statusBadges() {
        assertEquals(ServiceStatus.Running, serviceStatus("active", "running"))
        assertEquals(ServiceStatus.Active, serviceStatus("active", "exited"))
        assertEquals(ServiceStatus.Failed, serviceStatus("failed", "failed"))
        assertEquals(ServiceStatus.Transition, serviceStatus("activating", "start"))
        assertEquals(ServiceStatus.Transition, serviceStatus("deactivating", "stop"))
        assertEquals(ServiceStatus.Transition, serviceStatus("reloading", "running"))
        assertEquals(ServiceStatus.Stopped, serviceStatus("inactive", "dead"))
        assertEquals(ServiceStatus.Unknown, serviceStatus("", ""))
        assertEquals(ServiceBoot.Enabled, serviceBoot("enabled"))
        assertEquals(ServiceBoot.Disabled, serviceBoot("disabled"))
        assertEquals(ServiceBoot.Masked, serviceBoot("masked"))
        assertNull(serviceBoot("static"))
        assertNull(serviceBoot(""))
    }

    @Test
    fun filtersSearchesAndSorts() {
        val items = listOf(
            unit("zeta.service"),
            unit("alpha.service", active = "inactive", sub = "dead"),
            unit("broken.service", active = "failed", sub = "failed"),
            unit("oneshot.service", sub = "exited", description = "Runs once"),
            unit("ghost.service", active = "inactive", sub = "dead", load = "not-found"),
        )
        assertEquals(
            listOf("broken.service", "zeta.service", "alpha.service", "oneshot.service"),
            visibleServices(items, ServiceFilter.All, "").map { it.unit },
        )
        assertEquals(listOf("zeta.service"), visibleServices(items, ServiceFilter.Running, "").map { it.unit })
        assertEquals(listOf("broken.service"), visibleServices(items, ServiceFilter.Failed, "").map { it.unit })
        assertEquals(listOf("alpha.service"), visibleServices(items, ServiceFilter.Stopped, "").map { it.unit })
        assertEquals(listOf("oneshot.service"), visibleServices(items, ServiceFilter.All, "RUNS").map { it.unit })
        // not-found only when named exactly
        assertTrue(visibleServices(items, ServiceFilter.All, "gho").isEmpty())
        assertEquals(listOf("ghost.service"), visibleServices(items, ServiceFilter.All, "ghost").map { it.unit })
        assertEquals(listOf("ghost.service"), visibleServices(items, ServiceFilter.All, "Ghost.service").map { it.unit })
    }

    @Test
    fun actionsFollowStateRoleAndProtection() {
        val running = unit("a.service")
        assertEquals(
            listOf(ServiceAction.Stop, ServiceAction.Restart, ServiceAction.Disable),
            serviceActions(running, isAdmin = true, privilege = "root"),
        )
        assertTrue(serviceActions(running, isAdmin = false, privilege = "root").isEmpty())
        assertTrue(serviceActions(running.copy(protected = true), isAdmin = true, privilege = "root").isEmpty())
        assertEquals(
            listOf(ServiceAction.Start, ServiceAction.Enable),
            serviceActions(unit("b.service", active = "failed", sub = "failed", file = "disabled"), true, "sudo"),
        )
        assertEquals(
            listOf(ServiceAction.Start),
            serviceActions(unit("c.service", active = "inactive", sub = "dead", file = "static"), true, "sudo"),
        )
        assertEquals(
            listOf(ServiceAction.Stop, ServiceAction.Restart),
            serviceActions(unit("d.service", sub = "exited", file = "masked"), true, "sudo"),
        )
        assertTrue(serviceActions(unit("e.service", active = "activating", sub = "start", file = "static"), true, "sudo").isEmpty())
    }

    @Test
    fun buildsRequests() {
        val body = serviceActionBody(unit("nginx.service"), ServiceAction.Restart)
        assertEquals("nginx.service", body.getString("unit"))
        assertEquals("restart", body.getString("action"))
        assertEquals("unit=nginx.service&sinceMinutes=60&limit=200", serviceLogsQuery("nginx.service", 60, ServiceLogLevel.All))
        assertEquals(
            "unit=a%5Cx2db.service&sinceMinutes=10080&limit=200&level=warning",
            serviceLogsQuery("a\\x2db.service", 99999, ServiceLogLevel.Warning),
        )
        assertEquals("unit=x.service&sinceMinutes=1&limit=1&level=error", serviceLogsQuery("x.service", 0, ServiceLogLevel.Error, 0))
    }

    @Test
    fun actionOutcome() {
        val result = parseServiceActionResult(
            JSONObject("""{"ok":true,"data":{"ok":true,"unit":"a.service","action":"stop","activeState":"inactive","subState":"dead","unitFileState":"enabled"}}"""),
        )
        assertEquals("inactive", result.activeState)
        assertEquals(ServiceOutcome.Run(ServiceStatus.Stopped), serviceOutcome(ServiceAction.Stop, result))
        assertEquals(ServiceOutcome.Boot(ServiceBoot.Enabled), serviceOutcome(ServiceAction.Enable, result))
        assertEquals(ServiceOutcome.Run(ServiceStatus.Running), serviceOutcome(ServiceAction.Start, null))
        assertEquals(ServiceOutcome.Boot(ServiceBoot.Disabled), serviceOutcome(ServiceAction.Disable, null))
    }

    private val texts = DurationTexts("%d sn", "%d dk", "%d sa", "%d gün")

    @Test
    fun durationsAndDetails() {
        assertEquals("30 sn", formatDuration(30, texts))
        assertEquals("5 dk", formatDuration(300, texts))
        assertEquals("3 sa", formatDuration(3 * 3600 + 10, texts))
        assertEquals("2 gün", formatDuration(2 * 86400 + 5, texts))
        assertEquals("0 sn", formatDuration(-5, texts))
        val u = unit("a.service").copy(mainPid = 42, memoryBytes = 1536L * 1024 * 1024, since = 1_000, restarts = 3)
        val details = serviceDetails(u, nowMs = 1_000_000 + 600_000, texts = texts, locale = Locale.US)
        assertEquals(
            listOf(
                ServiceDetail.Pid(42),
                ServiceDetail.Memory("1.5 GB"),
                ServiceDetail.Since("10 dk", started = true),
                ServiceDetail.Restarts(3),
            ),
            details,
        )
        val stopped = unit("b.service", active = "inactive", sub = "dead").copy(since = 1_000, restarts = 0)
        assertEquals(listOf(ServiceDetail.Since("10 dk", started = false)), serviceDetails(stopped, 1_600_000, texts))
    }

    @Test
    fun parsesLogsOldestFirst() {
        val logs = parseServiceLogs(
            JSONObject(
                """{"observedAt":"2026-12-12T10:00:00Z","order":"newest_first","matched":3,"returned":2,"truncated":true,
                "entries":[
                  {"time":"2026-12-12T09:59:00Z","level":"error","unit":"a.service","message":"second"},
                  {"time":"2026-12-12T09:58:00Z","level":"info","unit":"a.service","message":"first"}
                ],
                "repeated":[{"count":12,"sample":"retrying"},{"count":2}],
                "limitations":["Only the last 60 minutes."]}""",
            ),
        )
        assertEquals(listOf("first", "second"), logs.entries.map { it.message })
        assertTrue(logs.truncated)
        assertEquals(listOf(RepeatedLog(12, "retrying")), logs.repeated)
        assertEquals(listOf("Only the last 60 minutes."), logs.limitations)
        assertEquals(LogSeverity.Error, logSeverity(logs.entries[1].level))
        assertEquals(LogSeverity.Warning, logSeverity("warning"))
        assertEquals(LogSeverity.Normal, logSeverity("info"))
        assertEquals(listOf("second"), filterServiceLogs(logs.entries, "SEC").map { it.message })
        assertEquals(2, filterServiceLogs(logs.entries, " ").size)
        val empty = parseServiceLogs(JSONObject("{}"))
        assertTrue(empty.entries.isEmpty())
        assertFalse(empty.truncated)
    }

    @Test
    fun formatsLogTimes() {
        val zone = ZoneId.of("Europe/Istanbul")
        val now = ZonedDateTime.of(2026, 12, 12, 15, 0, 0, 0, zone).toInstant().toEpochMilli()
        val today = ZonedDateTime.of(2026, 12, 12, 9, 5, 7, 0, zone).toInstant().toEpochMilli()
        val earlier = ZonedDateTime.of(2026, 12, 10, 23, 1, 2, 0, zone).toInstant().toEpochMilli()
        assertEquals("09:05:07", formatLogTime(today, now, zone, Locale.US))
        assertEquals("2026-12-10 23:01:02", formatLogTime(earlier, now, zone, Locale.US))
        assertEquals("", formatLogTime(0, now, zone))
        assertEquals(
            "09:05:07 error boom",
            formatLogLine(ServiceLogEntry(today, "error", "a.service", "boom"), now, zone),
        )
        // Unix seconds as a number are read too
        val numeric = parseServiceLogs(JSONObject("""{"entries":[{"time":1765530000,"level":"info","message":"x"}]}"""))
        assertEquals(1765530000000L, numeric.entries[0].timeMs)
    }

    /** A Windows device's reply: Service Control Manager services in systemd's words. */
    private val windowsReply = """{
      "privilege": "admin",
      "items": [
        {"unit":"Spooler","description":"Print Spooler","loadState":"loaded","activeState":"active","subState":"running",
         "unitFileState":"enabled","mainPid":2844,"memoryBytes":null,"since":null,"restarts":null,"protected":false},
        {"unit":"wuauserv","description":"Windows Update","loadState":"loaded","activeState":"inactive","subState":"stopped",
         "unitFileState":"manual","mainPid":null,"memoryBytes":null,"since":null,"restarts":null,"protected":false},
        {"unit":"EventLog","description":"Windows Event Log","loadState":"loaded","activeState":"active","subState":"running",
         "unitFileState":"enabled","mainPid":1520,"protected":true},
        {"unit":"Fax","description":"Fax","loadState":"loaded","activeState":"inactive","subState":"paused",
         "unitFileState":"disabled","protected":false},
        {"unit":"BITS","description":"Background Intelligent Transfer Service","loadState":"loaded","activeState":"activating",
         "subState":"start-pending","unitFileState":"enabled","mainPid":1200,"protected":false}
      ],
      "summary": {"total": 5, "running": 2, "failed": 0},
      "truncated": false
    }"""

    @Test
    fun windowsDevices() {
        val list = parseServiceList(JSONObject(windowsReply))
        assertEquals("admin", list.privilege)
        assertTrue(list.canChange)
        assertTrue(list.isWindows)
        assertFalse(parseServiceList(JSONObject(reply)).isWindows)
        val plain = parseServiceList(JSONObject("""{"privilege":"","items":[{"unit":"Spooler","activeState":"active"}]}"""))
        assertFalse(plain.canChange)
        assertFalse("without administrator rights only the platform says Windows", plain.isWindows)
        assertTrue(isWindowsPlatform("windows"))
        assertFalse(isWindowsPlatform("darwin"))
        assertFalse(isWindowsPlatform(null))
        assertTrue(isWindowsServiceName("Spooler"))
        assertFalse(isWindowsServiceName("nginx.service"))

        fun item(name: String) = list.items.first { it.unit == name }
        val spooler = item("Spooler")
        val manual = item("wuauserv")
        val eventLog = item("EventLog")
        val fax = item("Fax")
        val bits = item("BITS")
        assertEquals("Spooler", spooler.label)
        assertEquals(listOf("Spooler"), visibleServices(list.items, ServiceFilter.All, "spool").map { it.unit })
        assertEquals(listOf("wuauserv"), visibleServices(list.items, ServiceFilter.All, "windows update").map { it.unit })
        assertEquals(listOf("EventLog", "Spooler"), visibleServices(list.items, ServiceFilter.Running, "").map { it.unit })
        assertEquals(listOf("Fax", "wuauserv"), visibleServices(list.items, ServiceFilter.Stopped, "").map { it.unit })

        assertEquals(ServiceStatus.Stopped, manual.status)
        assertEquals(ServiceStatus.Paused, fax.status)
        assertEquals(ServiceStatus.Transition, bits.status)
        assertEquals(ServiceBoot.Manual, serviceBoot("manual", windows = true))
        assertEquals(ServiceBoot.Enabled, serviceBoot("enabled", windows = true))
        assertNull("never Maskeli on Windows", serviceBoot("masked", windows = true))
        assertNull(serviceBoot("static", windows = true))

        assertEquals(
            listOf(ServiceAction.Stop, ServiceAction.Restart, ServiceAction.Disable),
            serviceActions(spooler, isAdmin = true, privilege = "admin"),
        )
        assertEquals(
            listOf(ServiceAction.Start, ServiceAction.Enable, ServiceAction.Disable),
            serviceActions(manual, isAdmin = true, privilege = "admin"),
        )
        assertEquals(listOf(ServiceAction.Start, ServiceAction.Enable), serviceActions(fax, true, "admin"))
        assertTrue(serviceActions(eventLog, true, "admin").isEmpty())
        assertTrue(serviceActions(manual, true, "").isEmpty())
        assertTrue(serviceActions(manual, false, "admin").isEmpty())

        assertEquals(R.string.service_boot_manual, serviceBootLabel(ServiceBoot.Manual, windows = true))
        assertEquals(R.string.service_boot_automatic, serviceBootLabel(ServiceBoot.Enabled, windows = true))
        assertEquals(R.string.service_boot_disabled_windows, serviceBootLabel(ServiceBoot.Disabled, windows = true))
        assertEquals(R.string.service_boot_enabled, serviceBootLabel(ServiceBoot.Enabled))
        assertEquals(R.string.service_status_paused, serviceStatusLabel(ServiceStatus.Paused))
        assertEquals(R.string.service_enable_windows, serviceActionLabel(ServiceAction.Enable, windows = true))
        assertEquals(R.string.service_disable_windows, serviceActionLabel(ServiceAction.Disable, windows = true))
        assertEquals(R.string.service_enable, serviceActionLabel(ServiceAction.Enable))
        assertEquals(R.string.service_confirm_disable_windows, serviceActionConfirmText(ServiceAction.Disable, windows = true))
        assertEquals(R.string.services_no_privilege_windows, servicesNoPrivilegeLabel(true))
        assertEquals(R.string.services_no_privilege, servicesNoPrivilegeLabel(false))
        assertEquals(R.string.service_eventlog_title, serviceLogsTitle("Spooler"))
        assertEquals(R.string.container_logs_title, serviceLogsTitle("nginx.service"))
        assertEquals(
            R.string.service_boot_automatic,
            serviceOutcomeLabel(serviceOutcome(ServiceAction.Enable, ServiceActionResult("inactive", "stopped", "enabled")), windows = true),
        )

        assertEquals("unit=Spooler&sinceMinutes=60&limit=200", serviceLogsQuery("Spooler", 60, ServiceLogLevel.All))
        assertEquals("""{"unit":"Spooler","action":"enable"}""", serviceActionBody(spooler, ServiceAction.Enable).toString())
    }
    private val macosReply = """{"privilege":"sudo","items":[
      {"unit":"com.apple.logd","description":"logd","loadState":"loaded","activeState":"active","subState":"running","unitFileState":"static","mainPid":345,"protected":true},
      {"unit":"homebrew.mxcl.postgresql@16","description":"postgres","loadState":"loaded","activeState":"active","subState":"running","unitFileState":"enabled","mainPid":870,"protected":false},
      {"unit":"org.nginx.nginx","description":"nginx","loadState":"loaded","activeState":"failed","subState":"exited-78","unitFileState":"enabled","mainPid":null,"protected":false},
      {"unit":"com.example.off","description":"com.example.off","loadState":"not-loaded","activeState":"inactive","subState":"stopped","unitFileState":"disabled","protected":false}
    ],"summary":{"total":4,"running":2,"failed":1},"truncated":false}"""

    @Test
    fun macosDevices() {
        val list = parseServiceList(JSONObject(macosReply))
        assertEquals("sudo", list.privilege)
        assertTrue(list.canChange)
        assertFalse("dotted launchd labels never make it a Windows device", list.isWindows)
        assertTrue(list.isMacos)
        assertFalse(parseServiceList(JSONObject(reply)).isMacos)
        assertTrue(isMacosPlatform("macos"))
        assertTrue(isMacosPlatform("darwin"))
        assertFalse(isMacosPlatform("windows"))
        assertFalse(isMacosPlatform(null))
        assertTrue(isLaunchdLabel("org.nginx.nginx"))
        assertFalse(isLaunchdLabel("nginx.service"))
        assertFalse(isWindowsServiceName("org.nginx.nginx"))

        fun item(name: String) = list.items.first { it.unit == name }
        val nginx = item("org.nginx.nginx")
        assertEquals("labels are shown as they are", "org.nginx.nginx", nginx.label)
        assertEquals(ServiceStatus.Failed, nginx.status)
        assertTrue("Apple's daemons are protected", serviceActions(item("com.apple.logd"), true, "sudo").isEmpty())
        assertEquals(listOf(ServiceAction.Start, ServiceAction.Enable), serviceActions(item("com.example.off"), true, "sudo"))
        assertEquals(R.string.service_enable, serviceActionLabel(ServiceAction.Enable, windows = list.isWindows))
        assertEquals(R.string.service_disable, serviceActionLabel(ServiceAction.Disable, windows = list.isWindows))
        assertEquals(R.string.services_no_privilege, servicesNoPrivilegeLabel(list.isWindows))
        assertNull(serviceBoot("static", windows = list.isWindows))

        assertEquals(R.string.service_unifiedlog_title, serviceLogsTitle("org.nginx.nginx", "macos"))
        assertEquals("a dotted label without a platform", R.string.service_unifiedlog_title, serviceLogsTitle("org.nginx.nginx"))
        assertEquals(R.string.service_unifiedlog_source, serviceLogsSource("org.nginx.nginx", "darwin"))
        assertEquals(R.string.service_eventlog_title, serviceLogsTitle("Spooler"))
        assertEquals(R.string.container_logs_title, serviceLogsTitle("nginx.service", "linux"))
        assertNull(serviceLogsSource("nginx.service", "linux"))
        assertEquals(ServiceLogSource.UnifiedLog, serviceLogSource("nginx", "macos"))
        assertEquals(ServiceLogSource.EventLog, serviceLogSource("Spooler", "windows"))
        assertEquals(ServiceLogSource.Journal, serviceLogSource("cron", "linux"))

        assertEquals("unit=org.nginx.nginx&sinceMinutes=60&limit=200", serviceLogsQuery("org.nginx.nginx", 60, ServiceLogLevel.All))
        assertEquals("""{"unit":"org.nginx.nginx","action":"disable"}""", serviceActionBody(nginx, ServiceAction.Disable).toString())
    }
}
