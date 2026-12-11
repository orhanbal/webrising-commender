package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Locale

class FleetStatusTest {
    private fun health(
        cpu: Double? = 10.0,
        memory: Double? = 10.0,
        disk: Double? = 10.0,
        swap: Double? = null,
        swapTotal: Long? = null,
        hostname: String? = null,
        addresses: List<String> = emptyList(),
    ) = FleetHealth(
        cpuPercent = cpu, memoryPercent = memory, memoryTotalBytes = null, diskPercent = disk, diskMount = null,
        diskTotalBytes = null, diskAvailableBytes = null, networkReceivedBytes = null, networkTransmittedBytes = null,
        load1 = null, uptimeSeconds = null, processCount = null, observedAt = null,
        swapPercent = swap, swapTotalBytes = swapTotal, hostname = hostname, addresses = addresses,
    )

    private fun item(name: String, status: FleetStatus, health: FleetHealth? = health(), id: String = name) = FleetItem(
        id = id, name = name, platform = "linux", agentVersion = null,
        online = status != FleetStatus.Offline, health = health, error = null, status = status,
    )

    @Test
    fun newFieldsParse() {
        val items = parseFleetHealth(
            JSONObject(
                """{"observedAt":"2026-12-10T10:00:00Z","items":[
                {"id":"a","name":"venture","platform":"linux","online":true,"status":"online","rttMs":42,
                 "lastSeenAt":"2026-12-10T10:00:00Z","error":null,
                 "health":{"cpuPercent":12,"load1":0.5,"load5":0.6,"load15":0.7,"cpuCount":8,"swapPercent":3.5,
                  "swapTotalBytes":2048,"networkErrors":4,"addresses":["10.0.0.2","fd00::1","",5,"1.1.1.1","2.2.2.2","3.3.3.3"],
                  "hostname":"venture.lan"}},
                {"id":"b","name":"win","platform":"windows","online":true,"status":"unresponsive","rttMs":null,
                 "lastSeenAt":null,"health":null,"error":"timeout"},
                {"id":"c","name":"old","online":false,"health":null,"error":"offline"}]}""",
            ),
        )
        val a = items[0]
        assertEquals(FleetStatus.Online, a.status)
        assertEquals(42L, a.rttMs)
        assertEquals("2026-12-10T10:00:00Z", a.lastSeenAt)
        val h = a.health!!
        assertEquals(0.6, h.load5!!, 0.0)
        assertEquals(0.7, h.load15!!, 0.0)
        assertEquals(8, h.cpuCount)
        assertEquals(3.5, h.swapPercent!!, 0.0)
        assertEquals(2048L, h.swapTotalBytes)
        assertEquals(4L, h.networkErrors)
        assertEquals(listOf("10.0.0.2", "fd00::1", "1.1.1.1", "2.2.2.2"), h.addresses)
        assertEquals("venture.lan", h.hostname)

        assertEquals(FleetStatus.Unresponsive, items[1].status)
        assertNull(items[1].rttMs)
        assertNull(items[1].lastSeenAt)

        // An older gateway: no status, rtt, lastSeenAt or new health fields.
        val old = items[2]
        assertEquals(FleetStatus.Offline, old.status)
        assertNull(old.rttMs)
        assertNull(old.lastSeenAt)
    }

    @Test
    fun missingHealthFieldsStayNullNotZero() {
        val h = FleetHealth.from(JSONObject("""{"cpuPercent":5,"load1":0.1}"""))
        assertNull(h.load5)
        assertNull(h.load15)
        assertNull(h.cpuCount)
        assertNull(h.swapPercent)
        assertNull(h.swapTotalBytes)
        assertNull(h.networkErrors)
        assertNull(h.hostname)
        assertTrue(h.addresses.isEmpty())
    }

    @Test
    fun statusIsDerivedForOlderGateways() {
        assertEquals(FleetStatus.Online, deriveFleetStatus(null, online = true, hasHealth = true))
        assertEquals(FleetStatus.Unresponsive, deriveFleetStatus(null, online = true, hasHealth = false))
        assertEquals(FleetStatus.Offline, deriveFleetStatus(null, online = false, hasHealth = false))
        assertEquals(FleetStatus.Offline, deriveFleetStatus("offline", online = true, hasHealth = true))
        assertEquals(FleetStatus.Unresponsive, deriveFleetStatus("unresponsive", online = true, hasHealth = true))
        // An unknown value from a future gateway falls back to the derivation.
        assertEquals(FleetStatus.Online, deriveFleetStatus("sleeping", online = true, hasHealth = true))
        val parsed = FleetItem.from(JSONObject("""{"id":"x","name":"x","online":true,"health":null,"error":"timeout"}"""))
        assertEquals(FleetStatus.Unresponsive, parsed.status)
    }

    @Test
    fun groupsUseTheThresholds() {
        assertEquals(FleetGroup.Alert, fleetGroup(item("a", FleetStatus.Unresponsive, null)))
        assertEquals(FleetGroup.Alert, fleetGroup(item("a", FleetStatus.Online, health(cpu = 90.0))))
        assertEquals(FleetGroup.Alert, fleetGroup(item("a", FleetStatus.Online, health(disk = 95.0))))
        assertEquals(FleetGroup.Warning, fleetGroup(item("a", FleetStatus.Online, health(memory = 80.0))))
        assertEquals(FleetGroup.Warning, fleetGroup(item("a", FleetStatus.Online, health(swap = 85.0, swapTotal = 1024))))
        // Swap without a swap total is not counted; swap alone never makes an alert.
        assertEquals(FleetGroup.Healthy, fleetGroup(item("a", FleetStatus.Online, health(swap = 85.0, swapTotal = 0))))
        assertEquals(FleetGroup.Warning, fleetGroup(item("a", FleetStatus.Online, health(swap = 99.0, swapTotal = 1024))))
        assertEquals(FleetGroup.Healthy, fleetGroup(item("a", FleetStatus.Online, health(cpu = 79.9))))
        assertEquals(FleetGroup.Healthy, fleetGroup(item("a", FleetStatus.Online, health(cpu = null, memory = null, disk = null))))
        assertEquals(FleetGroup.Healthy, fleetGroup(item("a", FleetStatus.Online, null)))
        assertEquals(FleetGroup.Offline, fleetGroup(item("a", FleetStatus.Offline, health(cpu = 99.0))))
    }

    @Test
    fun sortsByImportanceThenName() {
        val items = listOf(
            item("zeta", FleetStatus.Offline, null),
            item("beta", FleetStatus.Online),
            item("Alpha", FleetStatus.Online),
            item("warn", FleetStatus.Online, health(memory = 85.0)),
            item("hot", FleetStatus.Online, health(cpu = 97.0)),
            item("Ghost", FleetStatus.Unresponsive, null),
            item("abel", FleetStatus.Offline, null),
        )
        assertEquals(
            listOf("Ghost", "hot", "warn", "Alpha", "beta", "abel", "zeta"),
            sortFleet(items).map { it.name },
        )
    }

    @Test
    fun filtersAndSearch() {
        val items = listOf(
            item("web-1", FleetStatus.Online, health(hostname = "web1.example", addresses = listOf("10.0.0.5"))),
            item("db", FleetStatus.Online, health(disk = 91.0, addresses = listOf("192.168.1.20", "fd00::20"))),
            item("mac", FleetStatus.Unresponsive, null),
            item("old", FleetStatus.Offline, null),
        )
        fun names(filter: FleetFilter, query: String = "") = visibleFleet(items, filter, query).map { it.name }
        assertEquals(listOf("db", "mac", "web-1", "old"), names(FleetFilter.All))
        assertEquals(listOf("db", "mac"), names(FleetFilter.Problems))
        assertEquals(listOf("db", "mac", "web-1"), names(FleetFilter.Online))
        assertEquals(listOf("old"), names(FleetFilter.Offline))
        assertEquals(listOf("web-1"), names(FleetFilter.All, "WEB1.EX"))
        assertEquals(listOf("db"), names(FleetFilter.All, " FD00::2 "))
        assertEquals(listOf("db"), names(FleetFilter.All, "168.1"))
        assertEquals(listOf("mac"), names(FleetFilter.All, "Ma"))
        assertEquals(emptyList<String>(), names(FleetFilter.Offline, "web"))
        assertTrue(matchesSearch(items[0], "   "))
        assertFalse(matchesSearch(items[2], "10.0"))
    }

    @Test
    fun storedFilterParses() {
        assertEquals(FleetFilter.Problems, FleetFilter.parse("Problems"))
        assertEquals(FleetFilter.All, FleetFilter.parse(null))
        assertEquals(FleetFilter.All, FleetFilter.parse("bogus"))
    }

    @Test
    fun cardTexts() {
        val h = FleetHealth.from(
            JSONObject("""{"load1":0.5,"load5":0.25,"load15":1,"swapPercent":12,"swapTotalBytes":0,"networkErrors":0}"""),
        )
        assertEquals("0.50 / 0.25 / 1.00", formatLoadTriple(h, "linux", Locale.ROOT))
        assertNull(formatLoadTriple(h, "windows", Locale.ROOT))
        assertNull(formatLoadTriple(FleetHealth.from(JSONObject("""{"load1":0.5}""")), "linux", Locale.ROOT))
        assertNull(swapPercentShown(h))
        assertEquals(12.0, swapPercentShown(h.copy(swapTotalBytes = 10))!!, 0.0)
        assertNull(networkErrorsShown(h))
        assertEquals(3L, networkErrorsShown(h.copy(networkErrors = 3)))
        assertNull(networkErrorsShown(h.copy(networkErrors = null)))
    }

    @Test
    fun agoTexts() {
        val texts = AgoTexts("az önce", "%d dk önce", "%d sa önce", "%d gün önce")
        val now = 1_000_000_000_000L
        assertNull(formatAgo(null, now, texts))
        assertNull(formatAgo(0L, now, texts))
        assertEquals("az önce", formatAgo(now - 30_000, now, texts))
        assertEquals("az önce", formatAgo(now + 5_000, now, texts)) // clock skew
        assertEquals("5 dk önce", formatAgo(now - 5 * 60_000, now, texts))
        assertEquals("2 sa önce", formatAgo(now - 2 * 3_600_000 - 59_000, now, texts))
        assertEquals("3 gün önce", formatAgo(now - 3 * 86_400_000L, now, texts))
    }

    @Test
    fun shortErrors() {
        assertNull(shortError(null))
        assertNull(shortError("  "))
        assertEquals("snapshot failed", shortError("snapshot failed\nstack…"))
        assertEquals("abcd…", shortError("abcdefgh", max = 5))
    }

    @Test
    fun sshItemsAndOsVersionParse() {
        val items = parseFleetHealth(
            JSONObject(
                """{"items":[
                {"id":"a","name":"venture","platform":"linux","online":true,"status":"online","kind":"agent",
                 "canEndProcesses":true,"health":{"cpuPercent":12,"osVersion":"Linux 24.04 Ubuntu"}},
                {"id":"ssh:c1:h1","name":"db-1","platform":"linux","agentVersion":null,"online":true,"status":"online",
                 "kind":"ssh","via":"Orhan's MacBook","canEndProcesses":false,"rttMs":null,"lastSeenAt":null,"update":null,
                 "health":{"cpuPercent":40,"osVersion":"Ubuntu 24.04 LTS","networkReceivedBytes":null,"addresses":[]}},
                {"id":"ssh:c1:h2","name":"db-2","online":false,"status":"offline","kind":"ssh","via":"Orhan's MacBook",
                 "error":"connector_offline","health":null},
                {"id":"old","name":"old","online":true,"health":{"cpuPercent":1,"osVersion":"  "}}
                ]}""",
            ),
        )
        assertEquals(4, items.size)
        val (agent, ssh, sshOff, old) = items
        assertEquals(FleetKind.Agent, agent.kind)
        assertTrue(agent.canEndProcesses)
        assertEquals("Linux 24.04 Ubuntu", agent.health?.osVersion)
        assertTrue(ssh.isSsh)
        assertEquals("Orhan's MacBook", ssh.via)
        assertFalse(ssh.canEndProcesses)
        assertEquals("Ubuntu 24.04 LTS", ssh.health?.osVersion)
        assertNull(ssh.health?.networkReceivedBytes)
        assertEquals(FleetStatus.Offline, sshOff.status)
        assertEquals("connector_offline", sshOff.error)
        // Older gateway: no kind, no canEndProcesses, blank osVersion.
        assertEquals(FleetKind.Agent, old.kind)
        assertNull(old.via)
        assertFalse(old.canEndProcesses)
        assertNull(old.health?.osVersion)
        assertEquals(FleetKind.Agent, FleetKind.parse("something-new"))
    }

    @Test
    fun searchMatchesOsVersion() {
        val withOs = item("web-1", FleetStatus.Online, health().copy(osVersion = "Windows 11 Pro"))
        assertTrue(matchesSearch(withOs, "windows 11"))
        assertFalse(matchesSearch(item("web-2", FleetStatus.Online), "windows"))
    }

    @Test
    fun sshItemsShareSortAndFiltersButNoProcessesOrRates() {
        val ssh = item("db", FleetStatus.Online, health(cpu = 95.0)).copy(kind = FleetKind.Ssh, via = "Mac")
        val sshOff = item("db-off", FleetStatus.Offline, null).copy(kind = FleetKind.Ssh)
        val agent = item("web", FleetStatus.Online)
        assertEquals(listOf("db", "web", "db-off"), sortFleet(listOf(agent, sshOff, ssh)).map { it.name })
        assertEquals(listOf("db"), visibleFleet(listOf(agent, sshOff, ssh), FleetFilter.Problems, "").map { it.name })
        assertEquals(listOf("db-off"), visibleFleet(listOf(agent, sshOff, ssh), FleetFilter.Offline, "").map { it.name })
        assertFalse(showsProcessesButton(ssh))
        assertTrue(showsProcessesButton(agent))
        assertFalse(showsProcessesButton(item("x", FleetStatus.Offline, null)))
        assertFalse(tracksNetworkRate(ssh))
        assertTrue(tracksNetworkRate(agent))
        assertFalse(tracksNetworkRate(item("y", FleetStatus.Online, null)))
    }
}
