package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class NetworkTest {
    private val networkReply = """{
      "ports": {"ports": [
        {"proto":"tcp","address":"0.0.0.0","port":443,"exposed":true,"pid":900,"process":"nginx","user":"root"},
        {"proto":"udp","address":"::","port":53,"exposed":true,"pid":null,"process":null,"user":null},
        {"proto":"TCP","address":"127.0.0.1","port":5432,"exposed":false,"pid":812,"process":"postgres","user":"postgres"},
        {"proto":"tcp","address":"0.0.0.0","port":22,"exposed":true,"pid":700,"process":"sshd"},
        {"proto":"tcp","address":"::1","port":6379},
        {"proto":"tcp","address":"0.0.0.0"},
        "junk"
      ], "partial": true, "note": "run as root to see all processes"},
      "firewall": {"active": true, "product": "windows", "summary": "All profiles on", "rules": 42,
        "profiles": [{"name":"Domain","enabled":true,"defaultInbound":"block"},{"name":"Public","enabled":false,"defaultInbound":"Allow"},{"enabled":true}]}
    }"""

    private val securityReply = """{"generatedAt":"2026-12-12T10:00:00Z","checks":[
      {"id":"reboot_required","status":"ok","title":"Reboot required","detail":"No reboot pending"},
      {"id":"failed_logins_24h","status":"critical","title":"Failed logins (24h)","detail":"250 failed SSH logins"},
      {"id":"firewall","status":"warn","title":"Firewall","detail":"ufw inactive"},
      {"id":"custom_check","status":"weird","title":"Custom check","detail":""},
      {"status":"ok","title":"no id"}
    ]}"""

    @Test
    fun readsTheNetworkReply() {
        val report = parseNetwork(JSONObject(networkReply))
        val ports = report.ports!!
        assertNull(report.portsError)
        assertTrue(ports.partial)
        assertEquals("run as root to see all processes", ports.note)
        assertEquals(listOf(22, 53, 443, 5432, 6379), ports.ports.map { it.port })
        val pg = ports.ports.single { it.port == 5432 }
        assertEquals("tcp", pg.proto)
        assertFalse(pg.exposed)
        assertEquals(812L, pg.pid)
        // No exposed flag: worked out from the address.
        assertFalse(ports.ports.single { it.port == 6379 }.exposed)
        assertEquals(3, ports.exposedCount)

        val f = report.firewall!!
        assertEquals(true, f.active)
        assertEquals("windows", f.product)
        assertEquals(42, f.rules)
        assertEquals(listOf(FirewallProfile("Domain", true, "block"), FirewallProfile("Public", false, "allow")), f.profiles)
        assertNull(f.error)
        assertEquals(SecurityTone.Success, firewallTone(f))
        assertEquals(ProductName.Res(R.string.firewall_product_windows), firewallProduct(f.product))
        assertEquals(ProductName.Plain("ufw"), firewallProduct("ufw"))
    }

    @Test
    fun aFailedPartBecomesItsErrorAndTheOtherStillShows() {
        val report = parseNetwork(
            JSONObject("""{"ports":{"error":"agent_update_required"},"firewall":{"active":null,"product":null,"summary":"","error":"needs root"}}"""),
        )
        assertNull(report.ports)
        assertEquals("agent_update_required", report.portsError)
        assertEquals(NetworkError.AgentUpdate, networkError(0, report.portsError!!))
        val f = report.firewall!!
        assertNull(f.active)
        assertEquals("needs root", f.error)
        assertEquals(NetworkError.NeedsRoot, networkError(0, f.error!!))
        assertEquals(SecurityTone.Neutral, firewallTone(f))

        val both = parseNetwork(JSONObject("""{"ports":{"error":"timeout","message":"The device did not answer"},"firewall":{"error":"x"}}"""))
        assertEquals("The device did not answer", both.portsError)
        assertNull(both.firewall)
        assertEquals("x", both.firewallError)

        val wrapped = parseNetwork(JSONObject("""{"ok":true,"data":{"ports":{"ports":[],"partial":false}}}"""))
        assertTrue(wrapped.ports!!.ports.isEmpty())
        assertNull(wrapped.firewall)
        assertEquals("", wrapped.firewallError)
    }

    @Test
    fun readsTheSecurityReply() {
        val s = parseSecurity(JSONObject(securityReply))!!
        assertEquals("2026-12-12T10:00:00Z", s.generatedAt)
        assertEquals(listOf("reboot_required", "failed_logins_24h", "firewall", "custom_check"), s.checks.map { it.id })
        assertEquals(
            listOf(SecurityStatus.Ok, SecurityStatus.Critical, SecurityStatus.Warn, SecurityStatus.Unknown),
            s.checks.map { it.status },
        )
        assertEquals(listOf("failed_logins_24h", "firewall", "custom_check", "reboot_required"), orderedChecks(s.checks).map { it.id })
        assertEquals(1, criticalCount(s.checks))
        assertEquals(1, warnCount(s.checks))
        assertNull(parseSecurity(JSONObject("""{"error":"device_offline"}""")))
    }

    @Test
    fun mapsStatusesToColours() {
        assertEquals(SecurityStatus.Ok, securityStatus("ok"))
        assertEquals(SecurityStatus.Warn, securityStatus("WARN"))
        assertEquals(SecurityStatus.Warn, securityStatus("warning"))
        assertEquals(SecurityStatus.Critical, securityStatus("critical"))
        assertEquals(SecurityStatus.Unknown, securityStatus("unknown"))
        assertEquals(SecurityStatus.Unknown, securityStatus(null))
        assertEquals(SecurityTone.Success, securityTone(SecurityStatus.Ok))
        assertEquals(SecurityTone.Warning, securityTone(SecurityStatus.Warn))
        assertEquals(SecurityTone.Danger, securityTone(SecurityStatus.Critical))
        assertEquals(SecurityTone.Neutral, securityTone(SecurityStatus.Unknown))
        assertEquals(R.string.security_status_critical, securityStatusLabel(SecurityStatus.Critical))
    }

    @Test
    fun filtersToExposedPorts() {
        val ports = parseNetwork(JSONObject(networkReply)).ports!!.ports
        assertEquals(listOf(22, 53, 443), visiblePorts(ports, exposedOnly = true).map { it.port })
        assertEquals(5, visiblePorts(ports, exposedOnly = false).size)
        assertTrue(isLoopback("127.0.0.53"))
        assertTrue(isLoopback("[::1]"))
        assertFalse(isLoopback("0.0.0.0"))
        assertFalse(isLoopback("::"))
    }

    @Test
    fun localizesCheckTitlesAndFallsBackToTheServersTitle() {
        val ids = listOf(
            "reboot_required", "updates_pending", "failed_logins_24h", "ssh_root_login", "ssh_password_auth",
            "local_admins", "firewall", "exposed_ports", "tls_certificates",
        )
        val titles = ids.map { assertNotNull(it, securityCheckTitle(it)); securityCheckTitle(it)!! }
        assertEquals(ids.size, titles.toSet().size)
        assertEquals(R.string.security_check_failed_logins, securityCheckTitle("failed_logins_24h"))
        assertNull(securityCheckTitle("custom_check"))
        assertEquals("Custom check", fallbackCheckTitle(SecurityCheck("custom_check", SecurityStatus.Ok, "Custom check", "")))
        assertEquals("custom_check", fallbackCheckTitle(SecurityCheck("custom_check", SecurityStatus.Ok, "", "")))
        // Every title has its English and Turkish text.
        val names = listOf(
            "security_check_reboot_required", "security_check_updates_pending", "security_check_failed_logins",
            "security_check_ssh_root_login", "security_check_ssh_password_auth", "security_check_local_admins",
            "security_check_firewall", "security_check_exposed_ports", "security_check_tls_certificates",
        )
        for (dir in listOf("values", "values-tr")) {
            val xml = File("src/main/res/$dir/strings.xml").readText()
            for (name in names) assertTrue("$dir lacks $name", xml.contains("name=\"$name\""))
        }
        assertTrue(File("src/main/res/values-tr/strings.xml").readText().contains(">Başarısız girişler (24 saat)<"))
    }

    @Test
    fun texts() {
        val p = ListeningPort("tcp", "::", 443, true, 900, "nginx", null)
        assertEquals("[::]:443", p.endpoint)
        assertEquals("0.0.0.0:22", p.copy(address = "0.0.0.0", port = 22).endpoint)
        assertEquals("nginx (900)", p.processText)
        assertEquals("PID 900", p.copy(process = null).processText)
        assertNull(p.copy(process = null, pid = null).processText)
    }

    @Test
    fun errors() {
        assertEquals(NetworkError.Offline, networkError(409, "device_offline"))
        assertEquals(NetworkError.AgentUpdate, networkError(409, "agent_update_required"))
        assertEquals(NetworkError.ConnectorOffline, networkError(409, "connector_offline", ssh = true))
        assertEquals(NetworkError.SshNotFound, networkError(404, "not_found", ssh = true))
        assertEquals(NetworkError.Forbidden, networkError(403, "forbidden"))
        assertEquals(NetworkError.Device, networkError(422, "the agent said no"))
        assertEquals(NetworkError.Other, networkError(500, ""))
        assertEquals(R.string.network_agent_update, networkErrorLabel(NetworkError.AgentUpdate))
        assertNull(networkErrorLabel(NetworkError.Device))
    }
}
