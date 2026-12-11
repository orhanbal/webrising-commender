package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.DayOfWeek
import java.time.Instant
import java.time.ZoneId

class ScheduledTasksTest {
    private val taskJson = """{"id":"0f8fad5b-d9cb-469f-a165-70867728950e","name":"Gece yedeği","target":{"kind":"device","deviceId":"7c9e6679-7425-40de-944b-e07fc1f90ae7"},
        "targetLabel":"web-1","command":"/usr/local/bin/backup.sh","schedule":{"kind":"cron","expr":"0 3 * * *"},"timezone":"Europe/Istanbul",
        "enabled":true,"timeoutSec":900,"notify":"always","createdBy":"user:x","createdAt":"2026-12-01T00:00:00.000Z","updatedAt":"2026-12-01T00:00:00.000Z",
        "nextRunAt":"2026-12-12T00:00:00.000Z","lastRun":{"id":"r1","taskId":"t","scheduledFor":"2026-12-11T00:00:00.000Z","startedAt":"2026-12-11T00:00:01.000Z",
        "finishedAt":"2026-12-11T00:00:31.400Z","status":"succeeded","exitCode":0,"runner":"agent","trigger":"schedule"}}"""

    @Test
    fun parsesTasksSortedByName() {
        val tasks = parseScheduledTasks(
            JSONObject("""{"items":[$taskJson,{"id":"a","name":"Ara","target":{"kind":"ssh","centerId":"c","hostId":"h","hostLabel":"db"},"command":"x","schedule":{"kind":"interval","minutes":30},"enabled":false,"nextRunAt":null},{"name":"no id"}]}"""),
        )
        assertEquals(listOf("Ara", "Gece yedeği"), tasks.map { it.name })
        val ssh = tasks[0]
        assertTrue(ssh.target.isSsh)
        assertEquals("db", ssh.target.hostLabel)
        assertEquals(TASK_DEFAULT_TIMEOUT, ssh.timeoutSec)
        assertEquals("failure", ssh.notify)
        assertNull(ssh.nextRunAt)
        assertNull(ssh.lastRun)
        val task = tasks[1]
        assertEquals("web-1", task.targetLabel)
        assertEquals(900, task.timeoutSec)
        assertEquals(Instant.parse("2026-12-12T00:00:00Z").toEpochMilli(), task.nextRunAt)
        val run = task.lastRun!!
        assertEquals("succeeded", run.status)
        assertEquals(0, run.exitCode)
        assertEquals(30L, run.durationSeconds)
        assertNull(run.output)
        assertEquals(run.finishedAt, run.shownAt)
    }

    @Test
    fun parsesRunsAndPreview() {
        val runs = parseTaskRuns(
            JSONObject("""{"items":[{"id":"r2","taskId":"t","scheduledFor":"2026-12-11T00:00:00.000Z","status":"failed","output":"boom\n","error":"exit 1","trigger":"manual"},{"id":"r1","taskId":"t","scheduledFor":"2026-12-10T00:00:00.000Z","status":"missed"}]}"""),
        )
        assertEquals(listOf("r2", "r1"), runs.map { it.id })
        assertEquals("boom\n", runs[0].output)
        assertEquals("exit 1", runs[0].error)
        assertNull(runs[0].durationSeconds)
        assertEquals(runs[1].scheduledFor, runs[1].shownAt)
        assertEquals(
            listOf(Instant.parse("2026-12-12T00:00:00Z").toEpochMilli()),
            parsePreview(JSONObject("""{"next":["2026-12-12T00:00:00.000Z","garbage"]}""")),
        )
    }

    @Test
    fun describesSchedulesLikeTheDesktopApps() {
        assertEquals(ScheduleWords.Daily("03:00"), describeSchedule(TaskSchedule.cron("0 3 * * *")))
        assertEquals(ScheduleWords.Weekdays("09:30"), describeSchedule(TaskSchedule.cron("30 9 * * 1-5")))
        assertEquals(ScheduleWords.Weekend("10:00"), describeSchedule(TaskSchedule.cron("0 10 * * 6,0")))
        assertEquals(ScheduleWords.Weekly(DayOfWeek.SUNDAY, "04:05"), describeSchedule(TaskSchedule.cron("5 4 * * 0")))
        assertEquals(ScheduleWords.Weekly(DayOfWeek.SUNDAY, "04:05"), describeSchedule(TaskSchedule.cron("5 4 * * 7")))
        assertEquals(ScheduleWords.Monthly(15, "02:00"), describeSchedule(TaskSchedule.cron("0 2 15 * *")))
        assertEquals(ScheduleWords.EveryMinutes(15), describeSchedule(TaskSchedule.cron("*/15 * * * *")))
        assertEquals(ScheduleWords.HourlyAt(7), describeSchedule(TaskSchedule.cron("7 * * * *")))
        assertEquals(ScheduleWords.Cron("0 3 1 1 *"), describeSchedule(TaskSchedule.cron("0 3 1 1 *")))
        assertEquals(ScheduleWords.Cron("bad"), describeSchedule(TaskSchedule.cron("bad")))
        assertEquals(ScheduleWords.EveryMinutes(45), describeSchedule(TaskSchedule.interval(45)))
        assertEquals(ScheduleWords.EveryHours(2), describeSchedule(TaskSchedule.interval(120)))
        assertEquals(ScheduleWords.EveryDays(1), describeSchedule(TaskSchedule.interval(1440)))
        assertEquals(ScheduleWords.Once(5L), describeSchedule(TaskSchedule.once(5L)))
    }

    @Test
    fun formFieldsRoundTrip() {
        assertEquals(ScheduleForm(ScheduleMode.Daily, 3, 0, expr = "0 3 * * *"), ScheduleForm.from(TaskSchedule.cron("0 3 * * *")))
        val weekly = ScheduleForm.from(TaskSchedule.weekly(DayOfWeek.FRIDAY, 22, 15))
        assertEquals(ScheduleMode.Weekly, weekly.mode)
        assertEquals(DayOfWeek.FRIDAY, weekly.day)
        assertEquals("15 22 * * 5", weekly.toSchedule(0).expr)
        assertEquals("15 22 * * 0", TaskSchedule.weekly(DayOfWeek.SUNDAY, 22, 15).expr)
        assertEquals(ScheduleMode.Cron, ScheduleForm.from(TaskSchedule.cron("*/5 * * * *")).mode)
        assertEquals(ScheduleForm(mode = ScheduleMode.Interval, minutes = 30), ScheduleForm.from(TaskSchedule.interval(30)))
        assertEquals(TaskSchedule.once(99), ScheduleForm(mode = ScheduleMode.Once).toSchedule(99))
    }

    @Test
    fun scheduleJsonMatchesTheServerSchema() {
        val cron = TaskSchedule.daily(3, 0).toJson()
        assertEquals(2, cron.length())
        assertEquals("0 3 * * *", cron.getString("expr"))
        val interval = TaskSchedule.interval(30).toJson()
        assertEquals(2, interval.length())
        assertEquals(30, interval.getInt("minutes"))
        val at = Instant.parse("2026-12-20T09:00:00Z").toEpochMilli()
        assertEquals("2026-12-20T09:00:00Z", TaskSchedule.once(at).toJson().getString("at"))
        val back = TaskSchedule.from(JSONObject("""{"kind":"once","at":"2026-12-20T09:00:00.000Z"}"""))
        assertEquals(at, back.at)
    }

    @Test
    fun draftValidatesAndBuildsTheBody() {
        val now = 1_000_000L
        val ok = TaskDraft(name = " Yedek ", target = TaskTarget.device("7c9e6679-7425-40de-944b-e07fc1f90ae7"), command = "backup.sh")
        assertNull(ok.validate(now))
        assertEquals(DraftProblem.Name, ok.copy(name = "  ").validate(now))
        assertEquals(DraftProblem.Name, ok.copy(name = "x".repeat(81)).validate(now))
        assertEquals(DraftProblem.Target, ok.copy(target = null).validate(now))
        assertEquals(DraftProblem.Command, ok.copy(command = "   ").validate(now))
        assertEquals(DraftProblem.CommandTooLong, ok.copy(command = "x".repeat(4001)).validate(now))
        assertEquals(DraftProblem.Timeout, ok.copy(timeoutSec = 5).validate(now))
        assertEquals(DraftProblem.Interval, ok.copy(schedule = TaskSchedule.interval(4)).validate(now))
        assertEquals(DraftProblem.OncePast, ok.copy(schedule = TaskSchedule.once(now)).validate(now))
        assertNull(ok.copy(schedule = TaskSchedule.once(now + 1)).validate(now))
        assertEquals(DraftProblem.Cron, ok.copy(schedule = TaskSchedule.cron("0 3 * *")).validate(now))

        val body = ok.copy(description = "  ", timezone = "").toJson()
        assertEquals("Yedek", body.getString("name"))
        assertEquals("", body.getString("description"))
        assertEquals("device", body.getJSONObject("target").getString("kind"))
        assertEquals("cron", body.getJSONObject("schedule").getString("kind"))
        assertEquals(TASK_DEFAULT_ZONE, body.getString("timezone"))
        assertEquals(600, body.getInt("timeoutSec"))
        assertEquals("failure", body.getString("notify"))
        assertTrue(body.getBoolean("enabled"))
    }

    @Test
    fun draftFromTaskKeepsItsFields() {
        val task = ScheduledTask.from(JSONObject(taskJson))
        val draft = TaskDraft.from(task)
        assertEquals("Gece yedeği", draft.name)
        assertTrue(draft.target!!.sameAs(TaskTarget.device("7C9E6679-7425-40DE-944B-E07FC1F90AE7")))
        assertEquals(900, draft.timeoutSec)
        assertEquals("always", draft.notify)
        assertEquals("Europe/Istanbul", draft.timezone)
        val ssh = TaskTarget("ssh", centerId = "c", hostId = "h", hostLabel = "db")
        assertTrue(ssh.sameAs(TaskTarget("ssh", centerId = "c", hostId = "h", hostLabel = "renamed")))
        assertFalse(ssh.sameAs(TaskTarget.device("c")))
        val json = ssh.toJson()
        assertEquals(listOf("ssh", "c", "h", "db"), listOf("kind", "centerId", "hostId", "hostLabel").map(json::getString))
    }

    @Test
    fun cronShapeToneTimeAndErrors() {
        assertTrue(cronLooksValid("*/5 * * * MON-FRI"))
        assertFalse(cronLooksValid("0 3 * *"))
        assertFalse(cronLooksValid(null))
        assertFalse(cronLooksValid("0 3 * * * *"))
        assertEquals(RunTone.Good, runTone("succeeded"))
        assertEquals(RunTone.Bad, runTone("failed"))
        assertEquals(RunTone.Warn, runTone("missed"))
        assertEquals(RunTone.Busy, runTone("queued"))
        assertEquals(RunTone.None, runTone(null))
        val istanbul = ZoneId.of("Europe/Istanbul")
        assertEquals("20.12.2026 12:00", taskTime(Instant.parse("2026-12-20T09:00:00Z").toEpochMilli(), istanbul))
        assertEquals("—", taskTime(null, istanbul))
        assertEquals("Europe/Istanbul", defaultTaskZone(istanbul))
        assertEquals(TASK_DEFAULT_ZONE, defaultTaskZone(ZoneId.of("UTC")))
        assertEquals(TaskErrorKind.ReadOnly, taskErrorKind(403, "forbidden", null))
        assertEquals(TaskErrorKind.Unsupported, taskErrorKind(404, "", null))
        assertEquals(TaskErrorKind.Billing, taskErrorKind(402, "billing_required", null))
        assertEquals(TaskErrorKind.Invalid, taskErrorKind(400, "invalid_schedule", "bad cron"))
        assertEquals(TaskErrorKind.Limit, taskErrorKind(409, "scheduled_task_limit", "this plan allows 3 scheduled tasks"))
        assertEquals(TaskErrorKind.Other, taskErrorKind(500, "", null))
        assertTrue(canEditTasks("admin"))
        assertFalse(canEditTasks("viewer"))
    }
}
