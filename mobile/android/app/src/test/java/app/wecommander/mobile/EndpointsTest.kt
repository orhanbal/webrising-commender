package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Locale

class EndpointsTest {
    private val now = parseTime("2026-12-12T12:00:00Z")

    private fun check(id: String, name: String, state: String) =
        EndpointCheck(id = id, name = name, kind = "http", target = "https://e.com", viaDeviceId = null, state = state)

    @Test
    fun parsesTheListResultsAndAlerts() {
        val checks = parseEndpointChecks(
            JSONObject(
                """{"checks":[
                  {"id":"c1","name":"Site","kind":"http","target":"https://example.com/health","via":{"kind":"gateway"},
                   "intervalSeconds":300,"timeoutMs":10000,"enabled":true,
                   "http":{"method":"HEAD","expectStatus":204,"contains":"ok","followRedirects":false},"tlsWarnDays":14,
                   "last":{"checkId":"c1","at":"2026-12-12T11:59:00.000Z","ok":true,"latencyMs":182,"status":204,
                           "tlsExpiresAt":"2027-01-23T12:00:00.000Z","tlsIssuer":"R11","tlsSubject":"CN=example.com"},
                   "state":"up","uptime24h":0.995,"openAlert":null,
                   "mutedUntil":"2026-12-12T20:00:00.000Z","muteId":"m1"},
                  {"id":"c2","name":"DB","kind":"tcp","target":"10.0.0.5:5432","via":{"kind":"device","id":"d-1"},
                   "intervalSeconds":60,"timeoutMs":3000,"enabled":false,
                   "last":{"ok":false,"latencyMs":null,"error":"timeout"},
                   "state":"paused","uptime24h":null,"openAlert":{"id":"a1","rule":"endpoint_down","severity":"critical"}},
                  {"id":"c3","name":"Cert","kind":"tls","target":"example.com","via":{"kind":"gateway"},
                   "http":{"method":"GET","expectStatus":"2xx-3xx"},"last":null,"state":"strange"},
                  {"name":"no id"}
                ]}""",
            ),
        )
        assertEquals(3, checks.size)
        val site = checks[0]
        val http = site.http!!
        assertEquals("HEAD", http.method)
        assertEquals("204", http.expectStatus)
        assertFalse(http.followRedirects)
        val last = site.last!!
        assertEquals(182.0, last.latencyMs!!, 0.0)
        assertEquals(204, last.status)
        assertEquals("R11", last.tlsIssuer)
        assertEquals(parseTime("2027-01-23T12:00:00Z"), last.tlsExpiresAt)
        assertEquals(0.995, site.uptime24h!!, 0.0)
        assertNull(site.openAlert)
        assertNull(site.viaDeviceId)
        assertEquals(parseTime("2026-12-12T20:00:00Z"), site.mutedUntil)
        assertEquals("m1", site.muteId)
        assertTrue(site.isMuted(now))
        assertFalse(site.isMuted(parseTime("2026-12-12T20:00:01Z")))
        val db = checks[1]
        assertEquals("d-1", db.viaDeviceId)
        assertFalse(db.enabled)
        val dbLast = db.last!!
        assertNull(dbLast.latencyMs)
        assertEquals("timeout", dbLast.error)
        assertEquals("critical", db.openAlert!!.severity)
        assertNull(db.uptime24h)
        assertNull(db.mutedUntil)
        assertNull(db.muteId)
        assertFalse(db.isMuted(now))
        assertEquals("2xx-3xx", checks[2].http!!.expectStatus)
        assertEquals("unknown", checks[2].state)
        assertEquals(ENDPOINT_DEFAULT_INTERVAL, checks[2].intervalSeconds)

        val results = parseEndpointResults(
            JSONObject("""{"results":[{"checkId":"c1","at":"2026-12-12T11:59:00.000Z","ok":false,"latencyMs":3200.5,"status":503,"error":"unexpected_status"}]}"""),
        )
        assertEquals(1, results.size)
        assertEquals(503, results[0].status)
        assertEquals("3201", endpointLatencyText(results[0].latencyMs))
    }

    @Test
    fun sortsDownFirstThenByName() {
        val sorted = sortEndpoints(
            listOf(
                check("1", "zeta", "up"), check("2", "beta", "down"), check("3", "Alpha", "paused"),
                check("4", "alpha", "down"), check("5", "gamma", "unknown"),
            ),
            Locale.ROOT,
        )
        assertEquals(listOf("4", "2", "3", "5", "1"), sorted.map { it.id })
    }

    @Test
    fun uptimeLatencyAndTlsDays() {
        assertEquals("100", endpointUptimeText(1.0, Locale.ROOT))
        assertEquals("99.5", endpointUptimeText(0.995, Locale.ROOT))
        assertEquals("99,9", endpointUptimeText(0.9999, Locale.forLanguageTag("tr")))
        assertEquals("0", endpointUptimeText(0.0, Locale.ROOT))
        assertNull(endpointUptimeText(null))
        assertNull(endpointLatencyText(null))
        val result = EndpointResult(null, null, true, 12.0, 200, null, now + 42L * 86_400_000 + 3_600_000, null, null)
        assertEquals(42, tlsDaysLeft(result, now))
        assertEquals(-1, tlsDaysLeft(result.copy(tlsExpiresAt = now - 3_600_000), now))
        assertNull(tlsDaysLeft(result.copy(tlsExpiresAt = null), now))
    }

    @Test
    fun targetsFollowTheKind() {
        assertTrue(endpointTargetValid("http", "https://example.com/health"))
        assertTrue(endpointTargetValid("http", "http://10.0.0.5:8080/"))
        assertFalse(endpointTargetValid("http", "ftp://example.com"))
        assertFalse(endpointTargetValid("http", "example.com"))
        assertTrue(endpointTargetValid("tcp", "db.example.com:5432"))
        assertTrue(endpointTargetValid("tcp", "[::1]:22"))
        assertFalse(endpointTargetValid("tcp", "db.example.com"))
        assertFalse(endpointTargetValid("tcp", "db.example.com:70000"))
        assertTrue(endpointTargetValid("tls", "example.com"))
        assertTrue(endpointTargetValid("tls", "example.com:8443"))
        assertFalse(endpointTargetValid("tls", "https://example.com"))
        assertTrue(endpointExpectValid("301"))
        assertFalse(endpointExpectValid("700"))
        assertFalse(endpointExpectValid("4xx"))
    }

    @Test
    fun draftValidates() {
        assertNull(EndpointDraft(name = "Site", target = "https://example.com").validate())
        assertEquals(EndpointProblem.Name, EndpointDraft(target = "https://example.com").validate())
        assertEquals(EndpointProblem.Target, EndpointDraft(name = "x", kind = "tcp", target = "db").validate())
        assertEquals(EndpointProblem.Device, EndpointDraft(name = "x", target = "https://e.com", viaDeviceId = "").validate())
        assertEquals(EndpointProblem.Timeout, EndpointDraft(name = "x", target = "https://e.com", timeoutMs = 500).validate())
        assertEquals(EndpointProblem.Interval, EndpointDraft(name = "x", target = "https://e.com", intervalSeconds = 120).validate())
        assertEquals(EndpointProblem.TlsWarn, EndpointDraft(name = "x", target = "https://e.com", tlsWarnDays = 0).validate())
        assertEquals(EndpointProblem.Expect, EndpointDraft(name = "x", target = "https://e.com", expectStatus = "abc").validate())
        assertEquals(EndpointProblem.Contains, EndpointDraft(name = "x", target = "https://e.com", contains = "a".repeat(201)).validate())
        // HTTP options do not matter for TCP.
        assertNull(EndpointDraft(name = "x", kind = "tcp", target = "db:5432", expectStatus = "nope").validate())
        assertTrue(EndpointDraft(target = "https://e.com").checksTls)
        assertFalse(EndpointDraft(target = "http://e.com").checksTls)
        assertTrue(EndpointDraft(kind = "tls").checksTls)
    }

    @Test
    fun httpBodyCarriesTheHttpOptions() {
        val body = EndpointDraft(
            name = " Site ", kind = "http", target = " https://example.com/health ", intervalSeconds = 60, timeoutMs = 5000,
            method = "HEAD", expectStatus = "204", contains = "ok", followRedirects = false, tlsWarnDays = 21,
        ).toJson()
        assertEquals("Site", body.getString("name"))
        assertEquals("https://example.com/health", body.getString("target"))
        assertEquals("gateway", body.getJSONObject("via").getString("kind"))
        assertFalse(body.getJSONObject("via").has("id"))
        assertEquals(60, body.getInt("intervalSeconds"))
        assertEquals(5000, body.getInt("timeoutMs"))
        assertTrue(body.getBoolean("enabled"))
        assertEquals(21, body.getInt("tlsWarnDays"))
        val http = body.getJSONObject("http")
        assertEquals("HEAD", http.getString("method"))
        assertEquals(204, http.get("expectStatus"))
        assertEquals("ok", http.getString("contains"))
        assertFalse(http.getBoolean("followRedirects"))
        val range = EndpointDraft(name = "a", target = "https://a.b", expectStatus = "2xx-3xx").toJson().getJSONObject("http")
        assertEquals("2xx-3xx", range.get("expectStatus"))
        assertFalse(range.has("contains"))
    }

    @Test
    fun tcpBodyOnADeviceHasNoHttp() {
        val body = EndpointDraft(name = "DB", kind = "tcp", target = "10.0.0.5:5432", viaDeviceId = "d-1", enabled = false).toJson()
        assertEquals("device", body.getJSONObject("via").getString("kind"))
        assertEquals("d-1", body.getJSONObject("via").getString("id"))
        assertFalse(body.has("http"))
        assertFalse(body.getBoolean("enabled"))
        assertEquals("""{"enabled":false}""", endpointEnabledBody(false).toString())
    }

    @Test
    fun draftRoundTripsACheck() {
        val check = EndpointCheck.from(
            JSONObject(
                """{"id":"c1","name":"Site","kind":"http","target":"https://e.com","via":{"kind":"device","id":"d-1"},
                   "intervalSeconds":900,"timeoutMs":2000,"http":{"method":"GET","expectStatus":200,"followRedirects":true},"tlsWarnDays":7}""",
            ),
        )!!
        val draft = EndpointDraft.from(check)
        assertEquals("d-1", draft.viaDeviceId)
        assertEquals("200", draft.expectStatus)
        assertEquals(900, draft.intervalSeconds)
        assertEquals(200, draft.toJson().getJSONObject("http").get("expectStatus"))
    }

    @Test
    fun pathsErrorsAndDevices() {
        assertEquals("/api/endpoint-checks/abc/results?hours=24", endpointResultsPath("abc"))
        assertEquals("/api/endpoint-checks/abc/results?hours=168", endpointResultsPath("abc", 1000))
        assertTrue(ENDPOINT_ID.matches("7b0c1d2e-0000-4000-8000-000000000001"))
        assertFalse(ENDPOINT_ID.matches("../alerts"))
        assertEquals(EndpointErrorKind.ReadOnly, endpointErrorKind(403, "forbidden"))
        assertEquals(EndpointErrorKind.Unsupported, endpointErrorKind(404, ""))
        assertEquals(EndpointErrorKind.Limit, endpointErrorKind(409, "limit_reached"))
        assertEquals(EndpointErrorKind.NotPublic, endpointErrorKind(400, "target_not_public"))
        assertEquals(EndpointErrorKind.Invalid, endpointErrorKind(400, "invalid_check"))
        assertEquals(EndpointErrorKind.Other, endpointErrorKind(500, ""))
        val devices = endpointViaDevices(
            listOf(
                Device("b", "web", "linux", true, null, null, null),
                Device("a", "Api", "linux", true, null, null, null),
                Device("c", "old", "linux", false, null, null, null),
                Device("d", "gone", "linux", true, null, null, "2026-12-01T00:00:00Z"),
            ),
            Locale.ROOT,
        )
        assertEquals(listOf("a", "b"), devices.map { it.id })
    }

    // ---- alerts ----

    private fun alert(rule: String, value: Double?, targetKind: String? = null) = AlertItem(
        id = "a1", deviceId = null, sshTargetId = null, targetName = "Site", rule = rule, subject = "c1", severity = "critical",
        state = "open", openedAt = now, acknowledgedAt = null, acknowledgedBy = null, resolvedAt = null, value = value,
        message = "", updatedAt = now, targetKind = targetKind,
    )

    private val tr = AlertTexts(
        diskFull = "", cpuHigh = "", memoryHigh = "", offline = "", serviceFailed = "", containerDown = "", zombies = "",
        endpointDown = "Uç nokta erişilemiyor: %1\$s", endpointSlow = "Uç nokta yavaş: %1\$s (%2\$s ms)",
        tlsExpiry = "TLS sertifikası %1\$s gün içinde bitiyor: %2\$s", tlsExpired = "TLS sertifikasının süresi doldu: %1\$s",
    )

    @Test
    fun endpointAlertTextsAndDestination() {
        assertEquals("Uç nokta erişilemiyor: Site", alertRuleText(alert("endpoint_down", null), tr, Locale.ROOT))
        assertEquals("Uç nokta yavaş: Site (3412 ms)", alertRuleText(alert("endpoint_slow", 3411.6), tr, Locale.ROOT))
        assertEquals("TLS sertifikası 9 gün içinde bitiyor: Site", alertRuleText(alert("tls_expiry", 9.0), tr, Locale.ROOT))
        assertEquals("TLS sertifikasının süresi doldu: Site", alertRuleText(alert("tls_expiry", 0.0), tr, Locale.ROOT))
        assertEquals("TLS sertifikasının süresi doldu: Site", alertRuleText(alert("tls_expiry", -3.0), tr, Locale.ROOT))
        assertEquals(AlertDestination.Endpoint, alertDestination(alert("endpoint_slow", 1.0)))
        assertEquals(AlertDestination.Endpoint, alertDestination(alert("endpoint_future", 1.0, "endpoint")))
        assertEquals(AlertDestination.Monitor, alertDestination(alert("disk_full", 90.0)))
        assertTrue(alert("tls_expiry", 1.0).isEndpoint)
        assertFalse(alert("disk_full", 1.0).isEndpoint)

        val parsed = AlertItem.from(
            JSONObject(
                """{"id":"a1","deviceId":null,"sshTargetId":null,"targetName":"Site","targetKind":"endpoint","rule":"endpoint_down",
                   "subject":"c1","severity":"critical","state":"open","openedAt":"2026-12-12T11:00:00.000Z",
                   "updatedAt":"2026-12-12T11:00:00.000Z","value":null,"message":""}""",
            ),
        )!!
        assertTrue(parsed.isEndpoint)
        assertEquals("endpoint", parsed.targetKind)
        assertEquals("c1", parsed.endpointId)

        // The gateway names the check in endpointCheckId; a rule this app does not know still opens the check.
        val named = AlertItem.from(
            JSONObject(
                """{"id":"a2","endpointCheckId":"c9","targetName":"API","rule":"endpoint_new","subject":"c9","severity":"warning",
                   "state":"open","openedAt":"2026-12-12T11:00:00.000Z","updatedAt":"2026-12-12T11:00:00.000Z","value":null,"message":"yeni"}""",
            ),
        )!!
        assertTrue(named.isEndpoint)
        assertEquals("c9", named.endpointId)
        assertEquals(AlertDestination.Endpoint, alertDestination(named))
    }
}
