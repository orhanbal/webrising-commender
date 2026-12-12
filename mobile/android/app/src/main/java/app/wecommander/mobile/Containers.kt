package app.wecommander.mobile

import org.json.JSONObject
import java.net.URLEncoder
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * Konteynerler: the Docker containers of one agent device (GET /api/devices/{id}/containers) or of
 * one shared SSH server (GET /api/ssh-targets/{target_id}/containers, the same routes and shapes),
 * their logs (…/containers/logs) and start/stop/restart (POST …/containers/action).
 * The models, the parsing (tolerant of missing fields and older agents), grouping and sorting,
 * which actions a state allows, the request building, the error mapping and the log filter.
 * Plain Kotlin (no Android types), covered by JVM unit tests.
 */

// ---- subject: an agent device or a shared SSH server ----

/**
 * What Konteynerler and Servisler are open for: an agent device or a shared SSH server
 * ([ref] carries the kind and id, as Yapay zekâ yetkileri). [readonly]: an SSH server shared
 * read-only (`preset` "readonly" in GET /api/ssh-targets): reads work, the action buttons are hidden.
 */
data class HostSubject(val ref: PermissionRef, val readonly: Boolean = false) {
    val id: String get() = ref.id
    val isSsh: Boolean get() = ref.kind == PermissionKind.Ssh

    /** "/api/devices/{id}" or "/api/ssh-targets/{target_id}"; null for an id the server would refuse. */
    val basePath: String? get() = ref.basePath

    /** A service's journal is not readable over SSH yet: no Loglar button there. */
    val showsServiceLogs: Boolean get() = !isSsh

    /** Start, stop and the rest: hidden up front on a read-only shared server. */
    val allowsActions: Boolean get() = !readonly

    companion object {
        fun device(id: String) = HostSubject(PermissionRef(PermissionKind.Device, id))

        /** [preset] from GET /api/ssh-targets ("readonly" or "approval"). */
        fun ssh(targetId: String, preset: String? = null) =
            HostSubject(PermissionRef(PermissionKind.Ssh, targetId), readonly = isReadonlyPreset(preset))

        /** An İzleme card: an "ssh" item's id is its target_id. */
        fun of(item: FleetItem) = HostSubject(PermissionRef.of(item))
    }
}

fun isReadonlyPreset(preset: String?): Boolean = preset?.trim()?.lowercase() == "readonly"

/** The read-only flag of [ref] from GET /api/ssh-targets; false for a device or a server not listed. */
fun sshReadonly(ref: PermissionRef, targets: List<PermissionSubject>): Boolean =
    ref.kind == PermissionKind.Ssh && targets.any { it.ref.id == ref.id && isReadonlyPreset(it.preset) }

/** "{base}{suffix}" ("/containers", "/services/logs?…"); null when the id is not one the server accepts. */
fun hostPath(ref: PermissionRef, suffix: String): String? = ref.basePath?.let { it + suffix }

enum class ContainerState(val wire: String) {
    Running("running"),
    Exited("exited"),
    Created("created"),
    Paused("paused"),
    Restarting("restarting"),
    Removing("removing"),
    Dead("dead"),
    Unknown(""),
    ;

    companion object {
        fun parse(value: String?): ContainerState =
            entries.firstOrNull { it != Unknown && it.wire == value?.trim()?.lowercase() } ?: Unknown
    }
}

enum class ContainerHealth {
    Healthy,
    Unhealthy,
    Starting,
    ;

    companion object {
        fun parse(value: String?): ContainerHealth? = when (value?.trim()?.lowercase()) {
            "healthy" -> Healthy
            "unhealthy" -> Unhealthy
            "starting" -> Starting
            else -> null
        }
    }
}

data class ContainerInfo(
    val id: String,
    val name: String,
    val image: String,
    val state: ContainerState,
    /** Docker's own status text ("Up 3 hours", "Exited (0) 2 days ago"). */
    val status: String,
    val created: String,
    val ports: String,
    val restartCount: Int?,
    val composeProject: String?,
    val composeService: String?,
    val health: ContainerHealth?,
    /** The daemon this container belongs to ("system" or "u<uid>"); actions and logs name it. */
    val daemon: String,
) {
    /** The name shown: the name, else the short id. */
    val label: String get() = name.ifBlank { id.take(12) }

    companion object {
        /** null when the row has no id (nothing could be done with it). */
        fun from(json: JSONObject, daemon: String): ContainerInfo? {
            val id = json.optNullable("id")?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            return ContainerInfo(
                id = id,
                name = json.optNullable("name")?.trim()?.removePrefix("/").orEmpty(),
                image = json.optNullable("image")?.trim().orEmpty(),
                state = ContainerState.parse(json.optNullable("state")),
                status = json.optNullable("status")?.trim().orEmpty(),
                created = json.optNullable("created")?.trim().orEmpty(),
                ports = json.optNullable("ports")?.trim().orEmpty(),
                restartCount = json.optLongOrNull("restartCount")?.takeIf { it >= 0 }?.toInt(),
                composeProject = json.optNullable("composeProject")?.trim()?.ifEmpty { null },
                composeService = json.optNullable("composeService")?.trim()?.ifEmpty { null },
                health = ContainerHealth.parse(json.optNullable("health")),
                daemon = daemon,
            )
        }
    }
}

data class DockerDaemon(
    val daemon: String,
    val kind: String,
    val label: String,
    val user: String?,
    val truncated: Boolean,
    /** "" when the daemon answered. */
    val error: String,
    val containers: List<ContainerInfo>,
) {
    /** The label shown: the daemon's label, else its id. */
    val title: String get() = label.ifBlank { daemon }
}

data class ContainerSummary(
    val total: Int = 0,
    val running: Int = 0,
    val stopped: Int = 0,
    val unhealthy: Int = 0,
    val restarting: Int = 0,
)

data class ContainerList(
    val dockerInstalled: Boolean,
    val daemons: List<DockerDaemon>,
    val summary: ContainerSummary,
    val observedAt: String?,
) {
    val truncated: Boolean get() = daemons.any { it.truncated }
}

fun parseContainerList(json: JSONObject): ContainerList {
    val array = json.optJSONArray("daemons")
    val daemons = if (array == null) emptyList() else (0 until array.length()).mapNotNull { i ->
        val d = array.optJSONObject(i) ?: return@mapNotNull null
        val id = d.optNullable("daemon")?.trim()?.ifEmpty { null } ?: "system"
        val rows = d.optJSONArray("containers")
        val containers = if (rows == null) emptyList() else (0 until rows.length()).mapNotNull { j ->
            rows.optJSONObject(j)?.let { runCatching { ContainerInfo.from(it, id) }.getOrNull() }
        }
        DockerDaemon(
            daemon = id,
            kind = d.optNullable("kind").orEmpty(),
            label = d.optNullable("label")?.trim().orEmpty(),
            user = d.optNullable("user"),
            truncated = d.optBooleanOrNull("truncated") ?: false,
            error = d.optNullable("error")?.trim().orEmpty(),
            containers = containers,
        )
    }
    val all = daemons.flatMap { it.containers }
    val s = json.optJSONObject("summary")
    val summary = if (s == null) {
        ContainerSummary(
            total = all.size,
            running = all.count { it.state == ContainerState.Running },
            stopped = all.count { it.state == ContainerState.Exited || it.state == ContainerState.Dead || it.state == ContainerState.Created },
            unhealthy = all.count { it.health == ContainerHealth.Unhealthy },
            restarting = all.count { it.state == ContainerState.Restarting },
        )
    } else {
        ContainerSummary(
            total = s.optLongOrNull("total")?.toInt() ?: all.size,
            running = s.optLongOrNull("running")?.toInt() ?: 0,
            stopped = s.optLongOrNull("stopped")?.toInt() ?: 0,
            unhealthy = s.optLongOrNull("unhealthy")?.toInt() ?: 0,
            restarting = s.optLongOrNull("restarting")?.toInt() ?: 0,
        )
    }
    return ContainerList(
        dockerInstalled = json.optBooleanOrNull("dockerInstalled") ?: true,
        daemons = daemons,
        summary = summary,
        observedAt = json.optNullable("observedAt"),
    )
}

// ---- grouping and sorting ----

/**
 * One block of rows: a compose project ([project] set) or the other containers ([project] null).
 * [daemonLabel] is set only when more than one daemon has containers.
 */
data class ContainerGroup(
    val daemon: String,
    val daemonLabel: String?,
    val project: String?,
    val containers: List<ContainerInfo>,
) {
    val key: String get() = "$daemon/${project ?: ""}"
}

/** Unhealthy or restarting first, then running, then the rest; then by name. */
fun containerRank(container: ContainerInfo): Int = when {
    container.health == ContainerHealth.Unhealthy || container.state == ContainerState.Restarting -> 0
    container.state == ContainerState.Running -> 1
    else -> 2
}

fun sortContainers(items: List<ContainerInfo>): List<ContainerInfo> =
    items.sortedWith(
        compareBy<ContainerInfo> { containerRank(it) }
            .thenBy(String.CASE_INSENSITIVE_ORDER) { it.label }
            .thenBy { it.id },
    )

/** Compose projects (A to Z) first, then "Diğer konteynerler", per daemon in the server's order. */
fun groupContainers(list: ContainerList): List<ContainerGroup> {
    val withContainers = list.daemons.filter { it.containers.isNotEmpty() }
    val prefix = withContainers.size > 1
    return withContainers.flatMap { daemon ->
        val byProject = daemon.containers.groupBy { it.composeProject }
        val projects = byProject.keys.filterNotNull().sortedWith(String.CASE_INSENSITIVE_ORDER)
        val label = if (prefix) daemon.title else null
        projects.map { ContainerGroup(daemon.daemon, label, it, sortContainers(byProject.getValue(it))) } +
            listOfNotNull(byProject[null]?.let { ContainerGroup(daemon.daemon, label, null, sortContainers(it)) })
    }
}

/** Daemons that failed, as "<label>: <error>". */
fun daemonErrors(list: ContainerList): List<String> =
    list.daemons.filter { it.error.isNotBlank() }.map { "${it.title}: ${it.error}" }

/** One part of the summary line; [warning] parts are shown in the warning color. */
enum class SummaryPart(val warning: Boolean) {
    Running(false),
    Stopped(false),
    Unhealthy(true),
    Restarting(true),
}

/** Running and stopped always; unhealthy and restarting only when above zero. */
fun summaryParts(summary: ContainerSummary): List<Pair<SummaryPart, Int>> = listOfNotNull(
    SummaryPart.Running to summary.running,
    SummaryPart.Stopped to summary.stopped,
    (SummaryPart.Unhealthy to summary.unhealthy).takeIf { summary.unhealthy > 0 },
    (SummaryPart.Restarting to summary.restarting).takeIf { summary.restarting > 0 },
)

/** "14:05:09" in the given zone, or null when the time cannot be read. */
fun formatObservedAt(iso: String?, zone: ZoneId = ZoneId.systemDefault(), locale: Locale = Locale.getDefault()): String? {
    val ms = iso?.let(::parseTime)?.takeIf { it > 0 } ?: return null
    return DateTimeFormatter.ofPattern("HH:mm:ss", locale).withZone(zone).format(Instant.ofEpochMilli(ms))
}

/** The "<status> · <ports>" detail; the restart count is added by the screen (it needs a translated label). */
fun containerDetails(container: ContainerInfo): List<String> =
    listOf(container.status, container.ports).filter { it.isNotBlank() }

// ---- actions ----

enum class ContainerAction(val wire: String) {
    Start("start"),
    Stop("stop"),
    Restart("restart"),
}

/** Başlat when not running; Durdur and Yeniden başlat when running, restarting or paused. */
fun containerActions(state: ContainerState): List<ContainerAction> = when (state) {
    ContainerState.Running, ContainerState.Restarting, ContainerState.Paused -> listOf(ContainerAction.Stop, ContainerAction.Restart)
    ContainerState.Removing -> emptyList()
    else -> listOf(ContainerAction.Start)
}

fun containerActionBody(container: ContainerInfo, action: ContainerAction): JSONObject = JSONObject()
    .put("daemon", container.daemon)
    .put("container", container.id)
    .put("action", action.wire)
    .put("name", container.label.take(256))

/** The state the agent reports after the action (`data.state`), or null. */
fun parseActionState(json: JSONObject): ContainerState? =
    (json.optJSONObject("data")?.optNullable("state") ?: json.optNullable("state"))
        ?.let(ContainerState::parse)?.takeIf { it != ContainerState.Unknown }

// ---- logs ----

val LogTails = listOf(100, 300, 1000)
const val DEFAULT_LOG_TAIL = 300

fun clampTail(tail: Int): Int = tail.coerceIn(1, 2000)

private fun enc(value: String): String = URLEncoder.encode(value, "UTF-8")

/** The query of a logs request, its values encoded. */
fun containerLogsQuery(daemon: String, container: String, tail: Int): String =
    "daemon=${enc(daemon)}&container=${enc(container)}&tail=${clampTail(tail)}"

data class ContainerLogs(
    val daemon: String,
    val container: String,
    val name: String,
    val text: String,
    val lines: Int,
    val truncated: Boolean,
)

fun parseContainerLogs(json: JSONObject): ContainerLogs {
    val text = json.optNullable("text").orEmpty()
    return ContainerLogs(
        daemon = json.optNullable("daemon").orEmpty(),
        container = json.optNullable("container").orEmpty(),
        name = json.optNullable("name").orEmpty(),
        text = text,
        lines = json.optLongOrNull("lines")?.toInt() ?: splitLogLines(text).size,
        truncated = json.optBooleanOrNull("truncated") ?: false,
    )
}

/** The lines of a log text (no trailing empty line). */
fun splitLogLines(text: String): List<String> =
    if (text.isEmpty()) emptyList() else text.trimEnd('\n').split('\n').map { it.trimEnd('\r') }

/** Lines that contain [query], ignoring case; blank keeps every line. */
fun filterLogLines(lines: List<String>, query: String): List<String> {
    val q = query.trim()
    if (q.isEmpty()) return lines
    return lines.filter { it.contains(q, ignoreCase = true) }
}

// ---- errors ----

enum class ContainerError {
    /** 409 device_offline: "Cihaz çevrimdışı." */
    Offline,

    /** SSH 409 connector_offline: the computer that reaches the server is offline. */
    ConnectorOffline,

    /** 403: listing needs viewer, actions need admin. */
    Forbidden,

    /** 400. */
    Invalid,

    /** 404 device_not_found. */
    NotFound,

    /** SSH 404: not this person's server, or no longer shared. */
    SshNotFound,

    /** SSH 422 code "readonly_preset": the server is shared read-only; the gateway's text is shown. */
    Readonly,

    /** 422 {ok:false,error}: the agent's own text, shown as is. */
    Device,

    /** Anything else (network, server). */
    Other,
}

/**
 * [code] is the reply's `error`, [reason] its `code` (sent by the SSH routes). A device keeps its
 * mapping; an SSH server adds connector_offline, its own 404 and readonly_preset.
 */
fun containerError(status: Int, code: String, ssh: Boolean = false, reason: String = ""): ContainerError {
    if (ssh) {
        when {
            reason == "readonly_preset" || code == "readonly_preset" -> return ContainerError.Readonly
            status == 409 || reason == "connector_offline" || code == "connector_offline" -> return ContainerError.ConnectorOffline
            status == 404 -> return ContainerError.SshNotFound
        }
    }
    return when {
        status == 409 || code == "device_offline" -> ContainerError.Offline
        status == 403 -> ContainerError.Forbidden
        status == 400 -> ContainerError.Invalid
        status == 404 -> ContainerError.NotFound
        status == 422 && code.isNotBlank() -> ContainerError.Device
        else -> ContainerError.Other
    }
}

/** The text a [ContainerError.Readonly] or [ContainerError.Device] shows: the server's own words, or null. */
fun serverErrorText(code: String, serverMessage: String?): String? =
    code.takeIf { it.isNotBlank() && it != "readonly_preset" } ?: serverMessage?.takeIf { it.isNotBlank() }
