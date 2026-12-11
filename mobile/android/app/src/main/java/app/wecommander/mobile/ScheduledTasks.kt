package app.wecommander.mobile

import org.json.JSONObject
import java.time.DayOfWeek
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/**
 * Zamanlanmış görevler: WECOMMANDER's own scheduled tasks, stored on the server
 * (gateway/src/scheduled-tasks-api.ts). The models, parsing, the create/edit draft and its
 * checks, schedules in words and the form fields of a schedule, as the Windows and macOS apps
 * have them (center-windows/Core/ScheduledTasks.cs). Plain Kotlin, covered by JVM unit tests.
 */

const val TASK_DEFAULT_TIMEOUT = 600
const val TASK_DEFAULT_ZONE = "Europe/Istanbul"
val TASK_NOTIFY_VALUES = listOf("failure", "always", "never")

/** Where a task runs: an agent device, or a saved SSH host run by the desktop app that saved it. */
data class TaskTarget(
    val kind: String,
    val deviceId: String? = null,
    val centerId: String? = null,
    val hostId: String? = null,
    val hostLabel: String? = null,
) {
    val isSsh: Boolean get() = kind == "ssh"

    fun toJson(): JSONObject = if (isSsh) {
        JSONObject().put("kind", "ssh").put("centerId", centerId).put("hostId", hostId).put("hostLabel", hostLabel)
    } else {
        JSONObject().put("kind", "device").put("deviceId", deviceId)
    }

    fun sameAs(other: TaskTarget?): Boolean = other != null && other.kind == kind &&
        if (isSsh) other.centerId == centerId && other.hostId == hostId else other.deviceId.equals(deviceId, ignoreCase = true)

    companion object {
        fun device(id: String) = TaskTarget("device", deviceId = id)

        fun from(json: JSONObject?): TaskTarget = when (json?.optNullable("kind")) {
            "ssh" -> TaskTarget("ssh", centerId = json.optNullable("centerId"), hostId = json.optNullable("hostId"), hostLabel = json.optNullable("hostLabel"))
            else -> TaskTarget("device", deviceId = json?.optNullable("deviceId"))
        }
    }
}

/** When a task runs: cron (5 fields), every N minutes, or once. */
data class TaskSchedule(
    val kind: String,
    val expr: String? = null,
    val minutes: Int? = null,
    /** Epoch milliseconds of a one-time run. */
    val at: Long? = null,
) {
    fun toJson(): JSONObject = when (kind) {
        "interval" -> JSONObject().put("kind", "interval").put("minutes", minutes ?: 0)
        "once" -> JSONObject().put("kind", "once").put("at", at?.let { Instant.ofEpochMilli(it).toString() } ?: JSONObject.NULL)
        else -> JSONObject().put("kind", "cron").put("expr", expr.orEmpty().trim())
    }

    companion object {
        fun cron(expr: String) = TaskSchedule("cron", expr = expr.trim())
        fun interval(minutes: Int) = TaskSchedule("interval", minutes = minutes)
        fun once(at: Long) = TaskSchedule("once", at = at)

        /** Every day at hour:minute (in the task's time zone). */
        fun daily(hour: Int, minute: Int) = cron("$minute $hour * * *")

        /** Every week on [day] at hour:minute (cron: 0 = Sunday). */
        fun weekly(day: DayOfWeek, hour: Int, minute: Int) = cron("$minute $hour * * ${day.value % 7}")

        fun from(json: JSONObject?): TaskSchedule = when (json?.optNullable("kind")) {
            "interval" -> TaskSchedule("interval", minutes = json.optLongOrNull("minutes")?.toInt())
            "once" -> TaskSchedule("once", at = json.optNullable("at")?.let(::parseTime)?.takeIf { it > 0 })
            else -> TaskSchedule("cron", expr = json?.optNullable("expr"))
        }
    }
}

/** One run of a task. */
data class TaskRun(
    val id: String,
    val taskId: String,
    val scheduledFor: Long?,
    val startedAt: Long?,
    val finishedAt: Long?,
    val status: String,
    val exitCode: Int?,
    val output: String?,
    val runner: String?,
    val trigger: String?,
    val error: String?,
) {
    /** The time shown for the run: finished, else started, else when it was due. */
    val shownAt: Long? get() = finishedAt ?: startedAt ?: scheduledFor

    /** Whole seconds between start and finish (null unless both are known). */
    val durationSeconds: Long?
        get() = if (startedAt != null && finishedAt != null) ((finishedAt - startedAt + 500) / 1000).coerceAtLeast(0) else null

    companion object {
        fun from(json: JSONObject) = TaskRun(
            id = json.optString("id"),
            taskId = json.optString("taskId"),
            scheduledFor = json.optTime("scheduledFor"),
            startedAt = json.optTime("startedAt"),
            finishedAt = json.optTime("finishedAt"),
            status = json.optString("status"),
            exitCode = json.optLongOrNull("exitCode")?.toInt(),
            output = if (!json.has("output") || json.isNull("output")) null else json.optString("output"),
            runner = json.optNullable("runner"),
            trigger = json.optNullable("trigger"),
            error = json.optNullable("error"),
        )
    }
}

data class ScheduledTask(
    val id: String,
    val name: String,
    val description: String?,
    val target: TaskTarget,
    /** The device's name, when the server knows it. */
    val targetLabel: String?,
    val command: String,
    val schedule: TaskSchedule,
    val timezone: String?,
    val enabled: Boolean,
    val timeoutSec: Int,
    val notify: String,
    val nextRunAt: Long?,
    val lastRun: TaskRun?,
) {
    companion object {
        fun from(json: JSONObject) = ScheduledTask(
            id = json.getString("id"),
            name = json.optString("name"),
            description = json.optNullable("description"),
            target = TaskTarget.from(json.optJSONObject("target")),
            targetLabel = json.optNullable("targetLabel"),
            command = json.optString("command"),
            schedule = TaskSchedule.from(json.optJSONObject("schedule")),
            timezone = json.optNullable("timezone"),
            enabled = json.optBoolean("enabled", false),
            timeoutSec = json.optLongOrNull("timeoutSec")?.toInt() ?: TASK_DEFAULT_TIMEOUT,
            notify = json.optNullable("notify") ?: "failure",
            nextRunAt = json.optTime("nextRunAt"),
            lastRun = json.optJSONObject("lastRun")?.let { runCatching { TaskRun.from(it) }.getOrNull() },
        )
    }
}

private fun JSONObject.optTime(key: String): Long? = optNullable(key)?.let(::parseTime)?.takeIf { it > 0 }

/** The tasks of GET /api/scheduled-tasks, by name; rows that cannot be read are skipped. */
fun parseScheduledTasks(json: JSONObject): List<ScheduledTask> {
    val array = json.optJSONArray("items") ?: return emptyList()
    return (0 until array.length()).mapNotNull { array.optJSONObject(it) }
        .mapNotNull { runCatching { ScheduledTask.from(it) }.getOrNull() }
        .sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.name })
}

/** The runs of GET …/runs, newest first as the server sends them. */
fun parseTaskRuns(json: JSONObject): List<TaskRun> {
    val array = json.optJSONArray("items") ?: return emptyList()
    return (0 until array.length()).mapNotNull { array.optJSONObject(it) }.mapNotNull { runCatching { TaskRun.from(it) }.getOrNull() }
}

/** The times of POST /api/scheduled-tasks/preview (epoch ms). */
fun parsePreview(json: JSONObject): List<Long> {
    val array = json.optJSONArray("next") ?: return emptyList()
    return (0 until array.length()).mapNotNull { (array.opt(it) as? String)?.let(::parseTime)?.takeIf { t -> t > 0 } }
}

// ---- the create / edit form ----

/** Why a draft cannot be saved. */
enum class DraftProblem { Name, Target, Command, CommandTooLong, Timeout, Notify, Interval, OncePast, Cron }

/** The task fields the create/edit form fills in. */
data class TaskDraft(
    val name: String = "",
    val description: String = "",
    val target: TaskTarget? = null,
    val command: String = "",
    val schedule: TaskSchedule = TaskSchedule.daily(3, 0),
    val timezone: String = TASK_DEFAULT_ZONE,
    val enabled: Boolean = true,
    val timeoutSec: Int = TASK_DEFAULT_TIMEOUT,
    val notify: String = "failure",
) {
    /** Null when it can be saved. */
    fun validate(nowMs: Long): DraftProblem? {
        val trimmed = name.trim()
        return when {
            trimmed.isEmpty() || trimmed.length > 80 -> DraftProblem.Name
            target == null -> DraftProblem.Target
            command.isBlank() -> DraftProblem.Command
            command.length > 4000 -> DraftProblem.CommandTooLong
            timeoutSec !in 10..3600 -> DraftProblem.Timeout
            notify !in TASK_NOTIFY_VALUES -> DraftProblem.Notify
            schedule.kind == "interval" && (schedule.minutes ?: 0) !in 5..10_080 -> DraftProblem.Interval
            schedule.kind == "once" && (schedule.at == null || schedule.at <= nowMs) -> DraftProblem.OncePast
            schedule.kind == "cron" && !cronLooksValid(schedule.expr) -> DraftProblem.Cron
            else -> null
        }
    }

    /** The POST /api/scheduled-tasks body (PATCH takes the same fields). */
    fun toJson(): JSONObject = JSONObject()
        .put("name", name.trim())
        .put("description", description.trim())
        .put("target", target?.toJson() ?: JSONObject.NULL)
        .put("command", command)
        .put("schedule", schedule.toJson())
        .put("timezone", timezone.trim().ifEmpty { TASK_DEFAULT_ZONE })
        .put("enabled", enabled)
        .put("timeoutSec", timeoutSec)
        .put("notify", notify)

    companion object {
        fun from(task: ScheduledTask) = TaskDraft(
            name = task.name,
            description = task.description.orEmpty(),
            target = task.target,
            command = task.command,
            schedule = task.schedule,
            timezone = task.timezone?.ifBlank { null } ?: TASK_DEFAULT_ZONE,
            enabled = task.enabled,
            timeoutSec = task.timeoutSec,
            notify = task.notify,
        )
    }
}

private val CRON_FIELD = Regex("^[\\d*/,\\-A-Za-z?]+$")
private val SMALL_NUMBER = Regex("^\\d{1,2}$")

/** A quick shape check (five fields); the server validates fully and the preview shows its message. */
fun cronLooksValid(expr: String?): Boolean {
    val parts = expr?.trim()?.split(Regex("\\s+"))?.filter { it.isNotEmpty() } ?: return false
    return parts.size == 5 && parts.all { CRON_FIELD.matches(it) }
}

/** A schedule in words; the screen turns each into its text. */
sealed class ScheduleWords {
    data class Daily(val time: String) : ScheduleWords()
    data class Weekdays(val time: String) : ScheduleWords()
    data class Weekend(val time: String) : ScheduleWords()
    data class Weekly(val day: DayOfWeek, val time: String) : ScheduleWords()
    data class Monthly(val day: Int, val time: String) : ScheduleWords()
    data class EveryMinutes(val minutes: Int) : ScheduleWords()
    data class EveryHours(val hours: Int) : ScheduleWords()
    data class EveryDays(val days: Int) : ScheduleWords()
    data class HourlyAt(val minute: Int) : ScheduleWords()
    data class Once(val at: Long?) : ScheduleWords()
    data class Cron(val expr: String) : ScheduleWords()
}

fun clock(hour: Int, minute: Int) = String.format(java.util.Locale.ROOT, "%02d:%02d", hour, minute)

/** Cron day of week (0 or 7 = Sunday). */
fun cronDay(value: Int): DayOfWeek = if (value % 7 == 0) DayOfWeek.SUNDAY else DayOfWeek.of(value % 7)

/** "Her gün saat 03:00", "Her 15 dakikada bir", … (the Windows app's rules); anything else as cron. */
fun describeSchedule(schedule: TaskSchedule): ScheduleWords {
    when (schedule.kind) {
        "interval" -> {
            val m = schedule.minutes ?: 0
            return when {
                m >= 60 && m % 1440 == 0 -> ScheduleWords.EveryDays(m / 1440)
                m >= 60 && m % 60 == 0 -> ScheduleWords.EveryHours(m / 60)
                else -> ScheduleWords.EveryMinutes(m)
            }
        }
        "once" -> return ScheduleWords.Once(schedule.at)
    }
    val expr = schedule.expr.orEmpty().trim()
    val f = expr.split(Regex("\\s+")).filter { it.isNotEmpty() }
    if (f.size != 5) return ScheduleWords.Cron(expr)
    val fixedTime = SMALL_NUMBER.matches(f[0]) && SMALL_NUMBER.matches(f[1]) && f[0].toInt() < 60 && f[1].toInt() < 24
    if (fixedTime && f[3] == "*") {
        val time = clock(f[1].toInt(), f[0].toInt())
        if (f[2] == "*" && f[4] == "*") return ScheduleWords.Daily(time)
        if (f[2] == "*" && f[4] == "1-5") return ScheduleWords.Weekdays(time)
        if (f[2] == "*" && (f[4] == "0,6" || f[4] == "6,0")) return ScheduleWords.Weekend(time)
        if (f[2] == "*" && SMALL_NUMBER.matches(f[4]) && f[4].toInt() <= 7) return ScheduleWords.Weekly(cronDay(f[4].toInt()), time)
        if (f[4] == "*" && SMALL_NUMBER.matches(f[2]) && f[2].toInt() in 1..31) return ScheduleWords.Monthly(f[2].toInt(), time)
    }
    if (f[1] == "*" && f[2] == "*" && f[3] == "*" && f[4] == "*") {
        val every = if (f[0].startsWith("*/")) f[0].substring(2).toIntOrNull() else null
        if (every != null && every > 0) return ScheduleWords.EveryMinutes(every)
        if (SMALL_NUMBER.matches(f[0]) && f[0].toInt() < 60) return ScheduleWords.HourlyAt(f[0].toInt())
    }
    return ScheduleWords.Cron(expr)
}

/** The form's schedule modes, in the picker's order. */
enum class ScheduleMode { Daily, Weekly, Interval, Once, Cron }

/** The form's fields for a schedule. */
data class ScheduleForm(
    val mode: ScheduleMode = ScheduleMode.Daily,
    val hour: Int = 3,
    val minute: Int = 0,
    val day: DayOfWeek = DayOfWeek.MONDAY,
    val minutes: Int = 60,
    /** Epoch ms of a one-time run; null: one hour from now when picked. */
    val at: Long? = null,
    val expr: String = "",
) {
    /** The schedule these fields describe (a one-time run without a time uses [fallbackAt]). */
    fun toSchedule(fallbackAt: Long): TaskSchedule = when (mode) {
        ScheduleMode.Daily -> TaskSchedule.daily(hour, minute)
        ScheduleMode.Weekly -> TaskSchedule.weekly(day, hour, minute)
        ScheduleMode.Interval -> TaskSchedule.interval(minutes)
        ScheduleMode.Once -> TaskSchedule.once(at ?: fallbackAt)
        ScheduleMode.Cron -> TaskSchedule.cron(expr)
    }

    companion object {
        /** Daily and weekly come back to their pickers; other cron texts open as cron. */
        fun from(schedule: TaskSchedule): ScheduleForm {
            when (schedule.kind) {
                "interval" -> return ScheduleForm(mode = ScheduleMode.Interval, minutes = schedule.minutes ?: 60)
                "once" -> return ScheduleForm(mode = ScheduleMode.Once, at = schedule.at)
            }
            val expr = schedule.expr.orEmpty().trim()
            val f = expr.split(Regex("\\s+")).filter { it.isNotEmpty() }
            if (f.size == 5 && SMALL_NUMBER.matches(f[0]) && SMALL_NUMBER.matches(f[1]) && f[2] == "*" && f[3] == "*" &&
                f[0].toInt() < 60 && f[1].toInt() < 24
            ) {
                val hour = f[1].toInt()
                val minute = f[0].toInt()
                if (f[4] == "*") return ScheduleForm(ScheduleMode.Daily, hour, minute, expr = expr)
                if (SMALL_NUMBER.matches(f[4]) && f[4].toInt() <= 7) {
                    return ScheduleForm(ScheduleMode.Weekly, hour, minute, day = cronDay(f[4].toInt()), expr = expr)
                }
            }
            return ScheduleForm(mode = ScheduleMode.Cron, expr = expr)
        }
    }
}

/** Days in the week picker order (Monday first). */
val WEEK_ORDER: List<DayOfWeek> = listOf(
    DayOfWeek.MONDAY, DayOfWeek.TUESDAY, DayOfWeek.WEDNESDAY, DayOfWeek.THURSDAY, DayOfWeek.FRIDAY, DayOfWeek.SATURDAY, DayOfWeek.SUNDAY,
)

/** The colour family of a run status badge. */
enum class RunTone { Good, Bad, Warn, Busy, None }

fun runTone(status: String?): RunTone = when (status) {
    "succeeded" -> RunTone.Good
    "failed" -> RunTone.Bad
    "missed", "skipped", "cancelled" -> RunTone.Warn
    "running", "queued" -> RunTone.Busy
    else -> RunTone.None
}

private val LOCAL_TIME: DateTimeFormatter = DateTimeFormatter.ofPattern("dd.MM.yyyy HH:mm")

/** "20.11.2026 03:00" in [zone]; "—" when unknown. */
fun taskTime(at: Long?, zone: ZoneId = ZoneId.systemDefault()): String =
    at?.takeIf { it > 0 }?.let { LOCAL_TIME.format(Instant.ofEpochMilli(it).atZone(zone)) } ?: "—"

/** The phone's IANA time zone (the server needs IANA names); Europe/Istanbul when it has none. */
fun defaultTaskZone(zone: ZoneId = ZoneId.systemDefault()): String =
    zone.id.takeIf { it.contains('/') } ?: TASK_DEFAULT_ZONE

/** Owner and admin change tasks; an unknown role is left to the server (it answers 403). */
fun canEditTasks(role: String?): Boolean = canUpdateRole(role)

/** How a failed scheduled-task call is shown. */
enum class TaskErrorKind {
    /** 403: only owners and admins change tasks. */
    ReadOnly,

    /** 404 without a code: an older server without scheduled tasks. */
    Unsupported,

    /** 402: the plan has no scheduled tasks. */
    Billing,

    /** 400 with the server's message (invalid schedule, unknown device …). */
    Invalid,

    /** 409 scheduled_task_limit (the server's message says the limit). */
    Limit,

    /** Anything else. */
    Other,
}

fun taskErrorKind(status: Int, code: String, message: String?): TaskErrorKind = when {
    status == 403 -> TaskErrorKind.ReadOnly
    status == 404 && code.isEmpty() -> TaskErrorKind.Unsupported
    status == 402 || code == "billing_required" -> TaskErrorKind.Billing
    status == 400 && !message.isNullOrBlank() -> TaskErrorKind.Invalid
    status == 409 && code == "scheduled_task_limit" -> TaskErrorKind.Limit
    else -> TaskErrorKind.Other
}
