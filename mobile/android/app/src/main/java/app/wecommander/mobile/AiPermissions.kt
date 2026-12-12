package app.wecommander.mobile

import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale

/**
 * "Yapay zekâ yetkileri" (docs/AI_PERMISSIONS.md; the web's AiPermissions.tsx): trust level with
 * an optional time limit, run as user/root, the safety net and the command allowlist of an agent
 * device (/api/devices/{id}) or of a shared SSH server (/api/ssh-targets/{target_id}).
 * The models, parsing, the password rule, change detection, request building and error mapping.
 * Plain Kotlin (no Android types), covered by JVM unit tests.
 */

enum class PermissionKind { Device, Ssh }

/** What the screen is open for; [encode] fits in a saved string. */
data class PermissionRef(val kind: PermissionKind, val id: String) {
    fun encode(): String = (if (kind == PermissionKind.Ssh) "ssh:" else "device:") + id

    /** The REST base path; null when the id is not one the server accepts. */
    val basePath: String?
        get() = when (kind) {
            PermissionKind.Device -> if (Api.ID.matches(id)) "/api/devices/${id.lowercase()}" else null
            PermissionKind.Ssh -> if (SSH_TARGET_ID.matches(id)) "/api/ssh-targets/$id" else null
        }

    companion object {
        val SSH_TARGET_ID = Regex("^ssh-[0-9a-f]{24}$")

        fun decode(value: String?): PermissionRef? {
            val text = value ?: return null
            return when {
                text.startsWith("ssh:") -> PermissionRef(PermissionKind.Ssh, text.removePrefix("ssh:"))
                text.startsWith("device:") -> PermissionRef(PermissionKind.Device, text.removePrefix("device:"))
                else -> null
            }
        }

        /** An İzleme card: an "ssh" item's id is its target_id. */
        fun of(item: FleetItem): PermissionRef =
            PermissionRef(if (item.isSsh) PermissionKind.Ssh else PermissionKind.Device, item.id)
    }
}

object Trust {
    const val STRICT = "strict"
    const val STANDARD = "standard"
    const val FULL = "full"
    val ALL = listOf(STRICT, STANDARD, FULL)

    fun rank(level: String): Int = ALL.indexOf(level).coerceAtLeast(0)

    /** Missing or unknown is standard. */
    fun normalize(level: String?): String = if (level in ALL) level!! else STANDARD
}

/** Full-trust time limits: 1 saat, 4 saat, 24 saat, 7 gün, Süre sınırı yok (null). */
val PERMISSION_DURATIONS: List<Int?> = listOf(60, 240, 1440, 10080, null)

/** The longest allowlist pattern the server takes. */
const val ALLOWLIST_PATTERN_MAX = 512

/** What a device or SSH target allows its AI now. */
data class PermissionSubject(
    val ref: PermissionRef,
    val name: String,
    /** "strict", "standard" or "full" (missing = standard). */
    val trustLevel: String,
    val trustFullUntil: String?,
    val runAsRoot: Boolean,
    /** A device whose agent itself runs as root (shown as "Root olarak" too). */
    val agentRoot: Boolean = false,
    val rootCapable: Boolean = false,
    val safetyNet: Boolean = true,
    val allowPower: Boolean = false,
    /** ssh: "readonly" or "approval". */
    val preset: String? = null,
    /** ssh: the computer whose app reaches the server. */
    val centerName: String? = null,
) {
    val isSsh: Boolean get() = ref.kind == PermissionKind.Ssh

    /** Root shown in the badges: run as root, or an agent that itself runs as root. */
    val showsRoot: Boolean get() = runAsRoot || agentRoot

    /** A full trust whose time is up counts as standard (as the server does). */
    fun currentTrust(nowMs: Long): String {
        if (trustLevel != Trust.FULL) return trustLevel
        val until = trustFullUntil?.let(::parseTime)?.takeIf { it > 0 } ?: return Trust.FULL
        return if (until <= nowMs) Trust.STANDARD else Trust.FULL
    }

    companion object {
        fun from(device: Device) = PermissionSubject(
            ref = PermissionRef(PermissionKind.Device, device.id),
            name = device.name,
            trustLevel = Trust.normalize(device.trustLevel),
            trustFullUntil = device.trustFullUntil,
            runAsRoot = device.runAs == "root",
            agentRoot = device.agentRoot,
            rootCapable = device.rootCapable,
            safetyNet = device.safetyNet,
            allowPower = device.safetyNetAllowPower,
        )

        /** One item of GET /api/ssh-targets; null without a target_id. */
        fun fromSshTarget(json: JSONObject): PermissionSubject? {
            val id = json.optNullable("target_id") ?: return null
            return PermissionSubject(
                ref = PermissionRef(PermissionKind.Ssh, id),
                name = json.optNullable("name") ?: id,
                trustLevel = Trust.normalize(json.optNullable("trust_level")),
                trustFullUntil = json.optNullable("trust_full_until"),
                runAsRoot = json.optNullable("run_as") == "root",
                rootCapable = json.optBooleanOrNull("root_capable") ?: (json.optNullable("sudo") == "sudoers"),
                safetyNet = json.optBooleanOrNull("safety_net") ?: true,
                allowPower = json.optBooleanOrNull("safety_net_allow_power") ?: false,
                preset = json.optNullable("preset"),
                centerName = json.optNullable("center_name"),
            )
        }
    }
}

fun parseSshTargets(json: JSONObject): List<PermissionSubject> {
    val array = json.optJSONArray("items") ?: return emptyList()
    return (0 until array.length()).mapNotNull { i ->
        array.optJSONObject(i)?.let { runCatching { PermissionSubject.fromSshTarget(it) }.getOrNull() }
    }
}

data class AllowEntry(val id: String, val pattern: String, val createdAt: String? = null)

fun parseAllowlist(json: JSONObject): List<AllowEntry> {
    val array = json.optJSONArray("items") ?: return emptyList()
    return (0 until array.length()).mapNotNull { i ->
        val item = array.optJSONObject(i) ?: return@mapNotNull null
        val id = item.optNullable("id") ?: return@mapNotNull null
        val pattern = item.optNullable("pattern") ?: return@mapNotNull null
        AllowEntry(id, pattern, item.optNullable("created_at"))
    }
}

/**
 * What the person picked on the screen. [durationIndex] null: keep the time limit of a subject
 * already on full trust (nothing chosen yet).
 */
data class PermissionDraft(
    val trust: String,
    val durationIndex: Int?,
    val root: Boolean,
    val safetyNet: Boolean,
    val allowPower: Boolean,
) {
    companion object {
        fun from(subject: PermissionSubject, nowMs: Long) = PermissionDraft(
            trust = subject.currentTrust(nowMs),
            durationIndex = null,
            root = subject.runAsRoot,
            safetyNet = subject.safetyNet,
            allowPower = subject.allowPower,
        )
    }
}

/** One REST call of a save. */
data class PermissionRequest(val method: String, val path: String, val body: JSONObject, val widens: Boolean)

/** The draft compared with the subject: what changed and whether the password is needed. */
data class PermissionPlan(
    val current: String,
    /** The duration button shown as chosen (null: none, the current limit stays). */
    val shownDuration: Int?,
    val sendTrust: Boolean,
    val trustRaise: Boolean,
    val runAsChanged: Boolean,
    val safetyChanged: Boolean,
    val needsPassword: Boolean,
) {
    val changed: Boolean get() = sendTrust || runAsChanged || safetyChanged

    /** The chosen duration has no end: the warning under the buttons. */
    fun noLimitChosen(draft: PermissionDraft): Boolean =
        draft.trust == Trust.FULL && shownDuration != null && PERMISSION_DURATIONS.getOrNull(shownDuration) == null
}

fun permissionPlan(subject: PermissionSubject, draft: PermissionDraft, nowMs: Long): PermissionPlan {
    val current = subject.currentTrust(nowMs)
    val shownDuration = draft.durationIndex ?: if (current == Trust.FULL) null else 0
    val sendTrust = draft.trust != current || (draft.trust == Trust.FULL && draft.durationIndex != null)
    // From the app every raise needs the password (strict → standard too), and so does
    // (re)choosing full trust or a full-trust duration.
    val trustRaise = sendTrust && (draft.trust == Trust.FULL || Trust.rank(draft.trust) > Trust.rank(current))
    val runAsChanged = draft.root != subject.runAsRoot
    val safetyChanged = draft.safetyNet != subject.safetyNet || draft.allowPower != subject.allowPower
    val needsPassword = trustRaise ||
        (draft.root && !subject.runAsRoot) ||
        (!draft.safetyNet && subject.safetyNet) ||
        (draft.allowPower && !subject.allowPower)
    return PermissionPlan(current, shownDuration, sendTrust, trustRaise, runAsChanged, safetyChanged, needsPassword)
}

/** Kaydet: something changed, nothing is being sent and a needed password is there. */
fun canSavePermissions(plan: PermissionPlan, password: String, busy: Boolean): Boolean =
    !busy && plan.changed && (!plan.needsPassword || password.isNotEmpty())

/**
 * The calls of one save, narrowing ones first (a refused widening then leaves nothing
 * half-widened). Every call carries the password when one was typed.
 */
fun permissionRequests(subject: PermissionSubject, draft: PermissionDraft, password: String, nowMs: Long): List<PermissionRequest> {
    val base = subject.ref.basePath ?: return emptyList()
    val plan = permissionPlan(subject, draft, nowMs)
    fun JSONObject.withPassword(): JSONObject = apply { if (password.isNotEmpty()) put("currentPassword", password) }
    val requests = mutableListOf<PermissionRequest>()
    if (plan.sendTrust) {
        val body = JSONObject().put("level", draft.trust)
        if (draft.trust == Trust.FULL) {
            val index = plan.shownDuration
            val minutes = if (index == null) null else PERMISSION_DURATIONS.getOrNull(index)
            minutes?.let { body.put("minutes", it) }
        }
        requests += PermissionRequest("PUT", "$base/trust", body.withPassword(), plan.trustRaise)
    }
    if (plan.runAsChanged) {
        requests += PermissionRequest(
            "PUT", "$base/run-as", JSONObject().put("runAs", if (draft.root) "root" else "user").withPassword(), draft.root,
        )
    }
    if (plan.safetyChanged) {
        val weakens = (!draft.safetyNet && subject.safetyNet) || (draft.allowPower && !subject.allowPower)
        requests += PermissionRequest(
            "PUT", "$base/safety-net",
            JSONObject().put("enabled", draft.safetyNet).put("allowPower", draft.allowPower).withPassword(), weakens,
        )
    }
    return requests.sortedBy { it.widens }
}

/** The trimmed pattern when it can be sent (not blank, at most 512 characters); else null. */
fun allowlistPattern(text: String): String? = text.trim().takeIf { it.isNotEmpty() && it.length <= ALLOWLIST_PATTERN_MAX }

/** Ekle: a pattern and the password (adding widens what runs without approval). */
fun canAddAllowlist(pattern: String, password: String, busy: Boolean): Boolean =
    !busy && allowlistPattern(pattern) != null && password.isNotEmpty()

fun allowlistAddBody(pattern: String, password: String): JSONObject =
    JSONObject().put("pattern", pattern.trim()).put("currentPassword", password)

/** How a failed permissions call is shown. */
enum class PermissionError {
    /** 403 reauthentication_failed: "Şifre yanlış ya da gerekli." */
    Password,

    /** 403 forbidden: "Bu işlem için yönetici yetkisi gerekir." */
    Forbidden,

    /** 400 pattern_not_allowed: "Bu komut eklenemez." */
    PatternNotAllowed,

    /** 409 pattern_exists: "Bu komut zaten listede." */
    PatternExists,

    /** 409 allowlist_full: "Liste dolu." */
    AllowlistFull,

    /** Anything else: the server's message, else its code. */
    Other,
}

fun permissionError(status: Int, code: String): PermissionError = when {
    code == "reauthentication_failed" -> PermissionError.Password
    code == "forbidden" || code == "admin_role_required" -> PermissionError.Forbidden
    code == "pattern_not_allowed" -> PermissionError.PatternNotAllowed
    code == "pattern_exists" -> PermissionError.PatternExists
    code == "allowlist_full" -> PermissionError.AllowlistFull
    status == 403 && code.isEmpty() -> PermissionError.Forbidden
    else -> PermissionError.Other
}

/** [PermissionError.Other]: the server's `message`, else its `error`; null when it gave neither. */
fun permissionErrorDetail(code: String, message: String?): String? =
    message?.trim()?.takeIf { it.isNotEmpty() } ?: code.trim().takeIf { it.isNotEmpty() }

/** "Tam güven bitişi: …" in the phone's zone and language (short date and time); null when unreadable. */
fun formatFullUntil(iso: String?, zone: ZoneId = ZoneId.systemDefault(), locale: Locale = Locale.getDefault()): String? {
    val ms = iso?.let(::parseTime)?.takeIf { it > 0 } ?: return null
    return DateTimeFormatter.ofLocalizedDateTime(FormatStyle.SHORT).withLocale(locale).format(Instant.ofEpochMilli(ms).atZone(zone))
}

/** What the person on a Linux machine runs once so root can be turned on. */
const val ALLOW_ROOT_COMMAND = "curl -fsSL https://wecommander.app/install.sh | sh -s -- --allow-root"
