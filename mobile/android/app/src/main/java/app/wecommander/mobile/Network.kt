package app.wecommander.mobile

import androidx.annotation.StringRes
import org.json.JSONArray
import org.json.JSONObject

/**
 * Ağ ve güvenlik (read-only): one agent device's or shared SSH server's listening ports and firewall
 * (GET /api/devices/{id}/network or /api/ssh-targets/{target_id}/network → {ports, firewall}, each
 * part its reply or {error}) and its security summary (GET …/security → {checks, generatedAt}).
 * The models, the parsing (tolerant of missing fields and of a part that failed), the status
 * mapping, the exposed filter, the check titles and the error mapping. Covered by JVM unit tests.
 */

data class ListeningPort(
    /** "tcp" or "udp" (lower case). */
    val proto: String,
    val address: String,
    val port: Int,
    /** Bound to a non-loopback address: reachable from outside the machine. */
    val exposed: Boolean,
    val pid: Long?,
    val process: String?,
    val user: String?,
) {
    /** "0.0.0.0:22", "[::]:443". */
    val endpoint: String
        get() = when {
            address.isEmpty() -> port.toString()
            ':' in address && !address.startsWith("[") -> "[$address]:$port"
            else -> "$address:$port"
        }

    /** "sshd (812)", "sshd", "PID 812", or null when neither is known. */
    val processText: String?
        get() = when {
            process != null && pid != null -> "$process ($pid)"
            process != null -> process
            pid != null -> "PID $pid"
            else -> null
        }
}

/** [partial]: some owning processes could not be read ([note] says why). */
data class PortList(val ports: List<ListeningPort>, val partial: Boolean, val note: String?) {
    val exposedCount: Int get() = ports.count { it.exposed }
}

/** A Windows firewall profile; [defaultInbound] "allow", "block" or null. */
data class FirewallProfile(val name: String, val enabled: Boolean, val defaultInbound: String?)

/** [active] null: not known ([error] says why). */
data class FirewallStatus(
    val active: Boolean?,
    val product: String?,
    val summary: String,
    val profiles: List<FirewallProfile>,
    val rules: Int?,
    val error: String?,
)

/** Each part, or the error code / message it came back with (the other part still shows). */
data class NetworkReport(val ports: PortList?, val portsError: String?, val firewall: FirewallStatus?, val firewallError: String?)

enum class SecurityStatus { Ok, Warn, Critical, Unknown }

/** [title]: the machine's English title, shown when [id] is not one this app knows. */
data class SecurityCheck(val id: String, val status: SecurityStatus, val title: String, val detail: String)

data class SecuritySummary(val checks: List<SecurityCheck>, val generatedAt: String?)

// ---- reading ----

private fun JSONObject.dataOr(vararg keys: String): JSONObject {
    val data = optJSONObject("data")
    return if (data != null && keys.none { has(it) }) data else this
}

private fun JSONObject.text(key: String): String? = optNullable(key)?.trim()?.takeIf { it.isNotEmpty() }

fun parseNetwork(json: JSONObject): NetworkReport {
    val root = json.dataOr("ports", "firewall")
    val portsNode = root.opt("ports")
    val firewallNode = root.opt("firewall")
    val ports = (portsNode as? JSONObject)?.let(::parsePorts)
    val firewall = (firewallNode as? JSONObject)?.let(::parseFirewall)
    return NetworkReport(
        ports = ports,
        portsError = if (ports == null) partError(portsNode) else null,
        firewall = firewall,
        firewallError = if (firewall == null) partError(firewallNode) else null,
    )
}

/** The listening_ports reply; null when it has no `ports` list (a failed part). */
fun parsePorts(json: JSONObject): PortList? {
    val array = json.optJSONArray("ports") ?: return null
    val list = (0 until array.length()).mapNotNull { i ->
        val o = array.optJSONObject(i) ?: return@mapNotNull null
        val port = o.optLongOrNull("port")?.takeIf { it in 0..65535 }?.toInt() ?: return@mapNotNull null
        val address = o.optNullable("address")?.trim().orEmpty()
        ListeningPort(
            proto = o.optNullable("proto")?.trim()?.lowercase().orEmpty(),
            address = address,
            port = port,
            exposed = o.optBooleanOrNull("exposed") ?: !isLoopback(address),
            pid = o.optLongOrNull("pid")?.takeIf { it > 0 },
            process = o.text("process"),
            user = o.text("user"),
        )
    }
    return PortList(sortPorts(list), json.optBooleanOrNull("partial") ?: false, json.text("note"))
}

/** The firewall_status reply; null when it is a bare {error} (a failed part). */
fun parseFirewall(json: JSONObject): FirewallStatus? {
    if (listOf("active", "summary", "product", "profiles").none { json.has(it) }) return null
    val profiles = json.optJSONArray("profiles")?.let { array ->
        (0 until array.length()).mapNotNull { i ->
            val p = array.optJSONObject(i) ?: return@mapNotNull null
            val name = p.text("name") ?: return@mapNotNull null
            val inbound = p.optNullable("defaultInbound")?.trim()?.lowercase()
            FirewallProfile(name, p.optBooleanOrNull("enabled") ?: false, inbound?.takeIf { it == "allow" || it == "block" })
        }
    }.orEmpty()
    return FirewallStatus(
        active = json.optBooleanOrNull("active"),
        product = json.text("product")?.lowercase(),
        summary = json.optNullable("summary")?.trim().orEmpty(),
        profiles = profiles,
        rules = json.optLongOrNull("rules")?.takeIf { it >= 0 }?.toInt(),
        error = json.text("error"),
    )
}

/** A part that came back as {error}: its message, else its code; "" when nothing was said. */
private fun partError(node: Any?): String = when (node) {
    is JSONObject -> node.text("message") ?: node.text("error") ?: ""
    is String -> node.trim()
    else -> ""
}

fun parseSecurity(json: JSONObject): SecuritySummary? {
    val root = json.dataOr("checks")
    val array: JSONArray = root.optJSONArray("checks") ?: return null
    val checks = (0 until array.length()).mapNotNull { i ->
        val c = array.optJSONObject(i) ?: return@mapNotNull null
        val id = c.text("id") ?: return@mapNotNull null
        SecurityCheck(id, securityStatus(c.optNullable("status")), c.optNullable("title")?.trim().orEmpty(), c.optNullable("detail")?.trim().orEmpty())
    }
    return SecuritySummary(checks, root.text("generatedAt"))
}

/** "ok" / "warn" / "critical"; anything else is unknown. */
fun securityStatus(raw: String?): SecurityStatus = when (raw?.trim()?.lowercase()) {
    "ok", "pass", "passed" -> SecurityStatus.Ok
    "warn", "warning" -> SecurityStatus.Warn
    "critical", "crit", "error", "fail", "failed" -> SecurityStatus.Critical
    else -> SecurityStatus.Unknown
}

/** 127.x, ::1, localhost: only the machine itself. */
fun isLoopback(address: String): Boolean {
    val a = address.trim().removePrefix("[").removeSuffix("]")
    return a.startsWith("127.") || a == "::1" || a.equals("localhost", ignoreCase = true) || a.lowercase().startsWith("::ffff:127.")
}

// ---- filter and order ----

fun sortPorts(ports: List<ListeningPort>): List<ListeningPort> =
    ports.sortedWith(compareBy<ListeningPort> { it.port }.thenBy { it.proto }.thenBy { it.address })

/** The shown rows: all, or only those reachable from outside ("yalnız dışa açık"). */
fun visiblePorts(ports: List<ListeningPort>, exposedOnly: Boolean): List<ListeningPort> =
    sortPorts(if (exposedOnly) ports.filter { it.exposed } else ports)

/** Critical first, then warnings, unknown, ok; the machine's order within each. */
fun orderedChecks(checks: List<SecurityCheck>): List<SecurityCheck> =
    checks.withIndex().sortedWith(
        compareBy<IndexedValue<SecurityCheck>> {
            when (it.value.status) {
                SecurityStatus.Critical -> 0
                SecurityStatus.Warn -> 1
                SecurityStatus.Unknown -> 2
                SecurityStatus.Ok -> 3
            }
        }.thenBy { it.index },
    ).map { it.value }

fun criticalCount(checks: List<SecurityCheck>) = checks.count { it.status == SecurityStatus.Critical }
fun warnCount(checks: List<SecurityCheck>) = checks.count { it.status == SecurityStatus.Warn }

// ---- texts ----

/** A known check's title in the app's language; null: show the machine's own title (or the id). */
@StringRes
fun securityCheckTitle(id: String): Int? = when (id) {
    "reboot_required" -> R.string.security_check_reboot_required
    "updates_pending" -> R.string.security_check_updates_pending
    "failed_logins_24h" -> R.string.security_check_failed_logins
    "ssh_root_login" -> R.string.security_check_ssh_root_login
    "ssh_password_auth" -> R.string.security_check_ssh_password_auth
    "local_admins" -> R.string.security_check_local_admins
    "firewall" -> R.string.security_check_firewall
    "exposed_ports" -> R.string.security_check_exposed_ports
    "tls_certificates" -> R.string.security_check_tls_certificates
    else -> null
}

/** The title shown when the id is not known: the machine's own, else the id. */
fun fallbackCheckTitle(check: SecurityCheck): String = check.title.ifBlank { check.id }

@StringRes
fun securityStatusLabel(status: SecurityStatus): Int = when (status) {
    SecurityStatus.Ok -> R.string.security_status_ok
    SecurityStatus.Warn -> R.string.security_status_warn
    SecurityStatus.Critical -> R.string.security_status_critical
    SecurityStatus.Unknown -> R.string.security_status_unknown
}

/** Colours: ok green, warn orange, critical red, unknown grey. */
enum class SecurityTone { Success, Warning, Danger, Neutral }

fun securityTone(status: SecurityStatus): SecurityTone = when (status) {
    SecurityStatus.Ok -> SecurityTone.Success
    SecurityStatus.Warn -> SecurityTone.Warning
    SecurityStatus.Critical -> SecurityTone.Danger
    SecurityStatus.Unknown -> SecurityTone.Neutral
}

fun firewallTone(f: FirewallStatus): SecurityTone = when (f.active) {
    true -> SecurityTone.Success
    false -> SecurityTone.Warning
    null -> SecurityTone.Neutral
}

@StringRes
fun firewallStateLabel(f: FirewallStatus): Int = when (f.active) {
    true -> R.string.firewall_active
    false -> R.string.firewall_inactive
    null -> R.string.security_status_unknown
}

/** A product's own name; [R.string] for the two with a localized name, else the product as sent. */
sealed interface ProductName {
    data class Res(@StringRes val id: Int) : ProductName
    data class Plain(val text: String) : ProductName
}

fun firewallProduct(product: String?): ProductName? = when (product) {
    null, "" -> null
    "windows" -> ProductName.Res(R.string.firewall_product_windows)
    "macos-alf" -> ProductName.Res(R.string.firewall_product_macos)
    else -> ProductName.Plain(product)
}

// ---- errors ----

/** What a failed read shows. */
enum class NetworkError { Offline, ConnectorOffline, AgentUpdate, NeedsRoot, Forbidden, NotFound, SshNotFound, Device, Other }

/** A refusal code (the reply's `error` or `code`, or a part's {error}) to what the screen says. */
fun networkError(status: Int, code: String, ssh: Boolean = false, reason: String = ""): NetworkError {
    val codes = setOf(code.trim(), reason.trim())
    return when {
        "agent_update_required" in codes -> NetworkError.AgentUpdate
        "needs root" in codes || "needs_root" in codes -> NetworkError.NeedsRoot
        "connector_offline" in codes -> NetworkError.ConnectorOffline
        "device_offline" in codes -> NetworkError.Offline
        else -> when (containerError(status, code, ssh, reason)) {
            ContainerError.Offline -> NetworkError.Offline
            ContainerError.ConnectorOffline -> NetworkError.ConnectorOffline
            ContainerError.Forbidden -> NetworkError.Forbidden
            ContainerError.NotFound -> NetworkError.NotFound
            ContainerError.SshNotFound -> NetworkError.SshNotFound
            ContainerError.Device, ContainerError.Readonly -> NetworkError.Device
            else -> NetworkError.Other
        }
    }
}

/** The text of a known error; null for [NetworkError.Device] and [NetworkError.Other] (the server's words, or the generic text). */
@StringRes
fun networkErrorLabel(error: NetworkError): Int? = when (error) {
    NetworkError.Offline -> R.string.containers_offline
    NetworkError.ConnectorOffline -> R.string.ssh_connector_offline
    NetworkError.AgentUpdate -> R.string.network_agent_update
    NetworkError.NeedsRoot -> R.string.network_needs_root
    NetworkError.Forbidden -> R.string.network_forbidden
    NetworkError.NotFound -> R.string.processes_not_found
    NetworkError.SshNotFound -> R.string.ssh_target_not_found
    NetworkError.Device, NetworkError.Other -> null
}
