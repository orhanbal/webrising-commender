package app.wecommander.mobile

import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.util.Locale
import kotlin.math.floor

// Uç noktalar (INF-16): HTTP, TCP and TLS checks the gateway (or an agent device, for targets on its own
// network) runs on a schedule (gateway endpoint-checks API). Everything here is plain logic
// (unit-tested); the screen is EndpointsScreen.kt and the loading EndpointsModel.kt.

val ENDPOINT_KINDS = listOf("http", "tcp", "tls")

/** The intervals the server takes (seconds). */
val ENDPOINT_INTERVALS = listOf(60, 300, 900, 3600)
const val ENDPOINT_DEFAULT_INTERVAL = 300
const val ENDPOINT_DEFAULT_TIMEOUT_MS = 10_000
const val ENDPOINT_MIN_TIMEOUT_MS = 1_000
const val ENDPOINT_MAX_TIMEOUT_MS = 30_000
const val ENDPOINT_DEFAULT_TLS_WARN_DAYS = 14
const val ENDPOINT_MAX_CHECKS = 50
const val ENDPOINT_MAX_CONTAINS = 200
const val ENDPOINT_MAX_NAME = 100
const val ENDPOINT_MAX_RESULT_HOURS = 168
val ENDPOINT_EXPECT_CHOICES = listOf("2xx", "2xx-3xx")

data class EndpointHttp(
    /** "GET" or "HEAD". */
    val method: String = "GET",
    /** "2xx", "2xx-3xx" or a status code ("200"); the server sends a string or a number. */
    val expectStatus: String = "2xx",
    val contains: String? = null,
    val followRedirects: Boolean = true,
)

/** One run of a check (stored, "Şimdi dene", or the editor's unsaved "Dene"). */
data class EndpointResult(
    val checkId: String?,
    val at: Long?,
    val ok: Boolean,
    val latencyMs: Double?,
    val status: Int?,
    val error: String?,
    val tlsExpiresAt: Long?,
    val tlsIssuer: String?,
    val tlsSubject: String?,
) {
    companion object {
        fun from(json: JSONObject): EndpointResult = EndpointResult(
            checkId = json.optNullable("checkId"),
            at = json.optNullable("at")?.let(::parseTime)?.takeIf { it > 0 },
            ok = json.optBoolean("ok", false),
            latencyMs = json.num("latencyMs"),
            status = json.num("status")?.toInt(),
            error = json.optNullable("error"),
            tlsExpiresAt = json.optNullable("tlsExpiresAt")?.let(::parseTime)?.takeIf { it > 0 },
            tlsIssuer = json.optNullable("tlsIssuer"),
            tlsSubject = json.optNullable("tlsSubject"),
        )
    }
}

data class EndpointOpenAlert(val id: String, val rule: String, val severity: String)

data class EndpointCheck(
    val id: String,
    val name: String,
    /** "http", "tcp" or "tls". */
    val kind: String,
    val target: String,
    /** null: the gateway; else the agent device that runs the check. */
    val viaDeviceId: String?,
    val intervalSeconds: Int = ENDPOINT_DEFAULT_INTERVAL,
    val timeoutMs: Int = ENDPOINT_DEFAULT_TIMEOUT_MS,
    val enabled: Boolean = true,
    val http: EndpointHttp? = null,
    val tlsWarnDays: Int = ENDPOINT_DEFAULT_TLS_WARN_DAYS,
    val last: EndpointResult? = null,
    /** "up", "down", "unknown" or "paused". */
    val state: String = "unknown",
    val uptime24h: Double? = null,
    val openAlert: EndpointOpenAlert? = null,
    /** Muted until (ms): the check runs and its alerts open, but no push or e-mail goes out. */
    val mutedUntil: Long? = null,
    /** That mute's id ("Sessizliği kaldır"). */
    val muteId: String? = null,
) {
    val isDown: Boolean get() = state == "down"

    /** Muted now. */
    fun isMuted(nowMs: Long): Boolean = (mutedUntil ?: 0L) > nowMs

    companion object {
        fun from(json: JSONObject): EndpointCheck? {
            val id = json.optNullable("id") ?: return null
            val via = json.optJSONObject("via")
            val http = json.optJSONObject("http")
            val alert = json.optJSONObject("openAlert")
            return EndpointCheck(
                id = id,
                name = json.optString("name"),
                kind = json.optString("kind").takeIf { it in ENDPOINT_KINDS } ?: "http",
                target = json.optString("target"),
                viaDeviceId = if (via?.optString("kind") == "device") via.optNullable("id") else null,
                intervalSeconds = json.num("intervalSeconds")?.toInt() ?: ENDPOINT_DEFAULT_INTERVAL,
                timeoutMs = json.num("timeoutMs")?.toInt() ?: ENDPOINT_DEFAULT_TIMEOUT_MS,
                enabled = json.optBoolean("enabled", true),
                http = http?.let {
                    EndpointHttp(
                        method = if (it.optString("method") == "HEAD") "HEAD" else "GET",
                        expectStatus = expectText(it.opt("expectStatus")),
                        contains = it.optNullable("contains"),
                        followRedirects = it.optBoolean("followRedirects", true),
                    )
                },
                tlsWarnDays = json.num("tlsWarnDays")?.toInt() ?: ENDPOINT_DEFAULT_TLS_WARN_DAYS,
                last = json.optJSONObject("last")?.let(EndpointResult::from),
                state = json.optString("state").takeIf { it in setOf("up", "down", "unknown", "paused") } ?: "unknown",
                uptime24h = json.num("uptime24h"),
                openAlert = alert?.optNullable("id")?.let { alertId ->
                    EndpointOpenAlert(alertId, alert.optString("rule"), if (alert.optString("severity") == "critical") "critical" else "warning")
                },
                mutedUntil = json.optNullable("mutedUntil")?.let(::parseTime)?.takeIf { it > 0 },
                muteId = json.optNullable("muteId"),
            )
        }
    }
}

private fun JSONObject.num(key: String): Double? =
    if (!has(key) || isNull(key)) null else optDouble(key).takeIf { !it.isNaN() }

private fun expectText(value: Any?): String = when (value) {
    is Number -> value.toInt().toString()
    is String -> value.ifEmpty { "2xx" }
    else -> "2xx"
}

fun parseEndpointChecks(json: JSONObject): List<EndpointCheck> {
    val array = json.optJSONArray("checks") ?: JSONArray()
    return (0 until array.length()).mapNotNull { array.optJSONObject(it)?.let(EndpointCheck::from) }
}

fun parseEndpointResults(json: JSONObject): List<EndpointResult> {
    val array = json.optJSONArray("results") ?: JSONArray()
    return (0 until array.length()).mapNotNull { array.optJSONObject(it)?.let(EndpointResult::from) }
}

/** The list: down first, then by name (then id, so the order never jumps). */
fun sortEndpoints(checks: Collection<EndpointCheck>, locale: Locale = Locale.getDefault()): List<EndpointCheck> =
    checks.sortedWith(
        compareByDescending<EndpointCheck> { it.isDown }
            .thenBy { it.name.lowercase(locale) }
            .thenBy { it.id },
    )

/** "99.5" (24 h uptime, rounded down to one decimal so 99.96 % is never 100 %); null when not known. */
fun endpointUptimeText(uptime: Double?, locale: Locale = Locale.getDefault()): String? {
    val u = uptime?.takeIf { !it.isNaN() } ?: return null
    val tenths = floor(u.coerceIn(0.0, 1.0) * 1000 + 1e-6) / 10
    return if (tenths == floor(tenths)) tenths.toLong().toString() else String.format(locale, "%.1f", tenths)
}

/** "182"; null without a latency. */
fun endpointLatencyText(ms: Double?): String? = ms?.takeIf { !it.isNaN() }?.let { Math.round(it).toString() }

/** Whole days until the certificate expires (negative: expired); null when not known. */
fun tlsDaysLeft(result: EndpointResult?, nowMs: Long): Int? =
    result?.tlsExpiresAt?.let { floor((it - nowMs) / 86_400_000.0).toInt() }

/** http: an absolute http(s) URL; tcp: host:port; tls: host or host:port. */
fun endpointTargetValid(kind: String, target: String): Boolean {
    val t = target.trim()
    if (t.isEmpty() || t.any { it.isWhitespace() }) return false
    if (kind == "http") {
        val uri = runCatching { URI(t) }.getOrNull() ?: return false
        return (uri.scheme == "http" || uri.scheme == "https") && !uri.host.isNullOrEmpty()
    }
    if (t.contains("://") || t.contains('/')) return false
    val (host, port) = splitHostPort(t)
    if (host.isEmpty()) return false
    if (port == null) return kind == "tls"
    return port in 1..65535
}

/** "db:5432" → ("db", 5432), "[::1]:443" → ("::1", 443), "example.com" → ("example.com", null); a bad port is 0. */
fun splitHostPort(target: String): Pair<String, Int?> {
    if (target.startsWith("[")) {
        val close = target.indexOf(']')
        if (close < 0) return "" to null
        val host = target.substring(1, close)
        val rest = target.substring(close + 1)
        if (rest.isEmpty()) return host to null
        return if (rest.startsWith(":")) host to (rest.substring(1).toIntOrNull()?.takeIf { rest.substring(1).all(Char::isDigit) } ?: 0) else "" to null
    }
    val colon = target.lastIndexOf(':')
    if (colon < 0 || target.indexOf(':') != colon) return target to null
    val portText = target.substring(colon + 1)
    return target.substring(0, colon) to (portText.takeIf { it.isNotEmpty() && it.all(Char::isDigit) }?.toIntOrNull() ?: 0)
}

fun endpointExpectValid(expect: String): Boolean {
    val e = expect.trim()
    if (e in ENDPOINT_EXPECT_CHOICES) return true
    return e.all(Char::isDigit) && (e.toIntOrNull() ?: 0) in 100..599
}

/** What the editor's check is missing, if anything (the screen shows its own text for each). */
enum class EndpointProblem { Name, Kind, Target, Device, Interval, Timeout, TlsWarn, Method, Expect, Contains }

/** What the editor holds; [toJson] is the body of POST, PATCH and POST …/test. */
data class EndpointDraft(
    val name: String = "",
    val kind: String = "http",
    val target: String = "",
    /** null: the gateway; "" chosen "device" but none picked; else the agent device. */
    val viaDeviceId: String? = null,
    val intervalSeconds: Int = ENDPOINT_DEFAULT_INTERVAL,
    val timeoutMs: Int = ENDPOINT_DEFAULT_TIMEOUT_MS,
    val enabled: Boolean = true,
    val method: String = "GET",
    val expectStatus: String = "2xx",
    val contains: String = "",
    val followRedirects: Boolean = true,
    val tlsWarnDays: Int = ENDPOINT_DEFAULT_TLS_WARN_DAYS,
) {
    /** The TLS warning applies: kind tls, or an https URL. */
    val checksTls: Boolean get() = kind == "tls" || (kind == "http" && target.trim().startsWith("https://", ignoreCase = true))

    fun validate(): EndpointProblem? = when {
        name.isBlank() || name.trim().length > ENDPOINT_MAX_NAME -> EndpointProblem.Name
        kind !in ENDPOINT_KINDS -> EndpointProblem.Kind
        !endpointTargetValid(kind, target) -> EndpointProblem.Target
        viaDeviceId != null && viaDeviceId.isEmpty() -> EndpointProblem.Device
        intervalSeconds !in ENDPOINT_INTERVALS -> EndpointProblem.Interval
        timeoutMs !in ENDPOINT_MIN_TIMEOUT_MS..ENDPOINT_MAX_TIMEOUT_MS -> EndpointProblem.Timeout
        tlsWarnDays !in 1..90 -> EndpointProblem.TlsWarn
        kind == "http" && method != "GET" && method != "HEAD" -> EndpointProblem.Method
        kind == "http" && !endpointExpectValid(expectStatus) -> EndpointProblem.Expect
        kind == "http" && contains.length > ENDPOINT_MAX_CONTAINS -> EndpointProblem.Contains
        else -> null
    }

    fun toJson(): JSONObject {
        val body = JSONObject()
            .put("name", name.trim())
            .put("kind", kind)
            .put("target", target.trim())
            .put(
                "via",
                if (!viaDeviceId.isNullOrEmpty()) JSONObject().put("kind", "device").put("id", viaDeviceId)
                else JSONObject().put("kind", "gateway"),
            )
            .put("intervalSeconds", intervalSeconds)
            .put("timeoutMs", timeoutMs)
            .put("enabled", enabled)
            .put("tlsWarnDays", tlsWarnDays)
        if (kind == "http") {
            val expect = expectStatus.trim()
            val http = JSONObject()
                .put("method", method)
                .put("expectStatus", if (expect.isNotEmpty() && expect.all(Char::isDigit)) expect.toInt() else expect)
                .put("followRedirects", followRedirects)
            if (contains.isNotEmpty()) http.put("contains", contains)
            body.put("http", http)
        }
        return body
    }

    companion object {
        fun from(check: EndpointCheck) = EndpointDraft(
            name = check.name,
            kind = check.kind,
            target = check.target,
            viaDeviceId = check.viaDeviceId,
            intervalSeconds = check.intervalSeconds,
            timeoutMs = check.timeoutMs,
            enabled = check.enabled,
            method = check.http?.method ?: "GET",
            expectStatus = check.http?.expectStatus ?: "2xx",
            contains = check.http?.contains.orEmpty(),
            followRedirects = check.http?.followRedirects ?: true,
            tlsWarnDays = check.tlsWarnDays,
        )
    }
}

/** Pause or resume: PATCH {"enabled": …}. */
fun endpointEnabledBody(enabled: Boolean): JSONObject = JSONObject().put("enabled", enabled)

/** GET …/results?hours= (1–168). */
fun endpointResultsPath(id: String, hours: Int = 24): String =
    "/api/endpoint-checks/$id/results?hours=${hours.coerceIn(1, ENDPOINT_MAX_RESULT_HOURS)}"

/** Ids are uuids or short tokens; anything else never reaches the URL. */
val ENDPOINT_ID = Regex("^[A-Za-z0-9_-]{1,64}$")

/** Agent devices that can run a check now (online, not revoked), by name. */
fun endpointViaDevices(devices: List<Device>, locale: Locale = Locale.getDefault()): List<Device> =
    devices.filter { it.online && it.revokedAt == null }.sortedBy { it.name.lowercase(locale) }

/** How a refused save or test is shown. */
enum class EndpointErrorKind { ReadOnly, Unsupported, Limit, NotPublic, Invalid, AgentUpdate, Other }

fun endpointErrorKind(status: Int, code: String): EndpointErrorKind = when {
    status == 403 -> EndpointErrorKind.ReadOnly
    status == 404 && code.isEmpty() -> EndpointErrorKind.Unsupported
    code == "limit_reached" -> EndpointErrorKind.Limit
    code == "target_not_public" -> EndpointErrorKind.NotPublic
    code == "invalid_check" -> EndpointErrorKind.Invalid
    code == "agent_update_required" -> EndpointErrorKind.AgentUpdate
    else -> EndpointErrorKind.Other
}
