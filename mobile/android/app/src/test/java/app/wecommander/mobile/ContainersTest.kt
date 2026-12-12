package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneId
import java.util.Locale

class ContainersTest {
    private fun container(
        id: String,
        name: String,
        state: ContainerState = ContainerState.Running,
        health: ContainerHealth? = null,
        project: String? = null,
        daemon: String = "system",
    ) = ContainerInfo(id, name, "img", state, "", "", "", null, project, null, health, daemon)

    private val reply = """{
      "dockerInstalled": true,
      "daemons": [
        {"daemon":"system","kind":"system","label":"Sistem","user":"root","socket":"/var/run/docker.sock","truncated":false,"error":"",
         "containers":[
           {"id":"aaa111","name":"web","image":"nginx:1.27","state":"running","status":"Up 3 hours","created":"2026-12-10",
            "ports":"0.0.0.0:80->80/tcp","restartCount":2,"composeProject":"shop","composeService":"web","health":"healthy"},
           {"id":"bbb222","name":"db","image":"postgres:16","state":"restarting","status":"Restarting (1) 5 seconds ago","created":"",
            "ports":"","composeProject":"shop","health":"unhealthy"},
           {"id":"ccc333","name":"/old","image":"busybox","state":"exited","status":"Exited (0) 2 days ago","created":"","ports":"","health":null},
           {"name":"no-id","state":"running"}
         ]},
        {"daemon":"u1000","kind":"rootless","label":"Rootless (kullanıcı orhan)","user":"orhan","socket":"","truncated":true,"error":"",
         "containers":[{"id":"ddd444","name":"dev","image":"node:22","state":"paused","status":"Up (Paused)","created":"","ports":""}]},
        {"daemon":"u1001","kind":"rootless","label":"Rootless (kullanıcı ali)","user":"ali","socket":"","truncated":false,
         "error":"Docker yanıt vermedi.","containers":[]}
      ],
      "summary":{"total":4,"running":1,"stopped":1,"unhealthy":1,"restarting":1},
      "observedAt":"2026-12-12T10:00:05.000Z"
    }"""

    @Test
    fun parsesTheServerReply() {
        val list = parseContainerList(JSONObject(reply))
        assertTrue(list.dockerInstalled)
        assertEquals(3, list.daemons.size)
        val system = list.daemons[0]
        assertEquals(3, system.containers.size) // the row without an id is dropped
        val web = system.containers[0]
        assertEquals("web", web.label)
        assertEquals(ContainerState.Running, web.state)
        assertEquals(ContainerHealth.Healthy, web.health)
        assertEquals(2, web.restartCount)
        assertEquals("shop", web.composeProject)
        assertEquals("system", web.daemon)
        assertEquals("old", system.containers[2].name)
        assertNull(system.containers[2].health)
        assertNull(system.containers[2].composeProject)
        assertEquals("u1000", list.daemons[1].containers[0].daemon)
        assertTrue(list.truncated)
        assertEquals(ContainerSummary(4, 1, 1, 1, 1), list.summary)
        assertEquals(listOf("Rootless (kullanıcı ali): Docker yanıt vermedi."), daemonErrors(list))
    }

    @Test
    fun olderRepliesAndMissingFields() {
        val list = parseContainerList(JSONObject("""{"dockerInstalled":false,"daemons":[]}"""))
        assertFalse(list.dockerInstalled)
        assertTrue(groupContainers(list).isEmpty())
        val computed = parseContainerList(
            JSONObject("""{"daemons":[{"daemon":"system","containers":[{"id":"x","state":"weird"},{"id":"y","state":"exited"}]}]}"""),
        )
        assertEquals(ContainerState.Unknown, computed.daemons[0].containers[0].state)
        assertEquals("x", computed.daemons[0].containers[0].label)
        assertEquals(2, computed.summary.total)
        assertEquals(1, computed.summary.stopped)
        assertEquals("system", computed.daemons[0].title)
    }

    @Test
    fun groupsByProjectAndPrefixesDaemonsOnlyWhenSeveralHaveContainers() {
        val groups = groupContainers(parseContainerList(JSONObject(reply)))
        assertEquals(listOf("shop", null, null), groups.map { it.project })
        assertEquals(listOf("Sistem", "Sistem", "Rootless (kullanıcı orhan)"), groups.map { it.daemonLabel })
        // Inside "shop": the restarting/unhealthy one first.
        assertEquals(listOf("db", "web"), groups[0].containers.map { it.name })

        val single = ContainerList(
            true,
            listOf(
                DockerDaemon(
                    "system", "system", "Sistem", null, false, "",
                    listOf(
                        container("1", "zeta", project = "b"), container("2", "alpha", project = "a"),
                        container("3", "misc"),
                    ),
                ),
                DockerDaemon("u1", "rootless", "R", null, false, "", emptyList()),
            ),
            ContainerSummary(), null,
        )
        val g = groupContainers(single)
        assertEquals(listOf("a", "b", null), g.map { it.project })
        assertTrue(g.all { it.daemonLabel == null })
    }

    @Test
    fun sortsUnhealthyAndRestartingFirstThenRunningThenByName() {
        val items = listOf(
            container("1", "b-exited", ContainerState.Exited),
            container("2", "b-running"),
            container("3", "a-running"),
            container("4", "z-restarting", ContainerState.Restarting),
            container("5", "y-unhealthy", health = ContainerHealth.Unhealthy),
            container("6", "a-exited", ContainerState.Exited),
        )
        assertEquals(
            listOf("y-unhealthy", "z-restarting", "a-running", "b-running", "a-exited", "b-exited"),
            sortContainers(items).map { it.name },
        )
    }

    @Test
    fun summaryPartsShowWarningsOnlyAboveZero() {
        assertEquals(
            listOf(SummaryPart.Running to 3, SummaryPart.Stopped to 1),
            summaryParts(ContainerSummary(4, 3, 1, 0, 0)),
        )
        val parts = summaryParts(ContainerSummary(6, 3, 1, 2, 1))
        assertEquals(listOf(SummaryPart.Running, SummaryPart.Stopped, SummaryPart.Unhealthy, SummaryPart.Restarting), parts.map { it.first })
        assertTrue(parts.filter { it.first.warning }.all { it.second > 0 })
    }

    @Test
    fun observedAtInLocalTime() {
        assertEquals("13:00:05", formatObservedAt("2026-12-12T10:00:05.000Z", ZoneId.of("Europe/Istanbul"), Locale.ROOT))
        assertNull(formatObservedAt(null))
        assertNull(formatObservedAt("garbage"))
    }

    @Test
    fun actionsFollowTheState() {
        val stopRestart = listOf(ContainerAction.Stop, ContainerAction.Restart)
        assertEquals(stopRestart, containerActions(ContainerState.Running))
        assertEquals(stopRestart, containerActions(ContainerState.Restarting))
        assertEquals(stopRestart, containerActions(ContainerState.Paused))
        assertEquals(listOf(ContainerAction.Start), containerActions(ContainerState.Exited))
        assertEquals(listOf(ContainerAction.Start), containerActions(ContainerState.Created))
        assertEquals(listOf(ContainerAction.Start), containerActions(ContainerState.Dead))
        assertTrue(containerActions(ContainerState.Removing).isEmpty())
    }

    @Test
    fun buildsTheRequests() {
        val c = container("abc123", "web", daemon = "u1000")
        val body = containerActionBody(c, ContainerAction.Restart)
        assertEquals("u1000", body.getString("daemon"))
        assertEquals("abc123", body.getString("container"))
        assertEquals("restart", body.getString("action"))
        assertEquals("web", body.getString("name"))
        assertEquals("daemon=u1000&container=abc123&tail=300", containerLogsQuery("u1000", "abc123", 300))
        assertEquals("daemon=a+b%26c&container=x%2Fy&tail=2000", containerLogsQuery("a b&c", "x/y", 9000))
        assertEquals("tail=1", containerLogsQuery("s", "c", 0).substringAfterLast('&'))
        assertEquals(ContainerState.Exited, parseActionState(JSONObject("""{"ok":true,"data":{"ok":true,"state":"exited"}}""")))
        assertNull(parseActionState(JSONObject("""{"ok":true}""")))
    }

    @Test
    fun parsesAndFiltersLogs() {
        val logs = parseContainerLogs(
            JSONObject(
                """{"daemon":"system","container":"abc","name":"web","truncated":true,
                  "text":"2026-12-12T10:00:00Z GET /\n2026-12-12T10:00:01Z [stderr] Error: boom\n2026-12-12T10:00:02Z GET /health\n"}""",
            ),
        )
        assertTrue(logs.truncated)
        assertEquals(3, logs.lines)
        val lines = splitLogLines(logs.text)
        assertEquals(3, lines.size)
        assertEquals(listOf(lines[1]), filterLogLines(lines, "ERROR"))
        assertEquals(2, filterLogLines(lines, "get").size)
        assertEquals(lines, filterLogLines(lines, "  "))
        assertTrue(splitLogLines("").isEmpty())
    }

    @Test
    fun mapsErrors() {
        assertEquals(ContainerError.Offline, containerError(409, "device_offline"))
        assertEquals(ContainerError.Forbidden, containerError(403, "forbidden"))
        assertEquals(ContainerError.Invalid, containerError(400, "invalid_request"))
        assertEquals(ContainerError.NotFound, containerError(404, "device_not_found"))
        assertEquals(ContainerError.Device, containerError(422, "Bu cihazda Docker kurulu değil."))
        assertEquals(ContainerError.Other, containerError(422, ""))
        assertEquals(ContainerError.Other, containerError(500, ""))
    }
}
