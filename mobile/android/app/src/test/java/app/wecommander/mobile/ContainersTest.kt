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

    @Test
    fun mapsSshErrors() {
        // The device mapping is unchanged.
        assertEquals(ContainerError.NotFound, containerError(404, "target_not_found"))
        assertEquals(ContainerError.Offline, containerError(409, "connector_offline"))
        // A shared SSH server: its own 404, the computer offline, and a read-only refusal.
        assertEquals(ContainerError.SshNotFound, containerError(404, "Not found", ssh = true, reason = "target_not_found"))
        assertEquals(ContainerError.ConnectorOffline, containerError(409, "The computer is off.", ssh = true, reason = "connector_offline"))
        assertEquals(ContainerError.ConnectorOffline, containerError(409, "connector_offline", ssh = true))
        assertEquals(ContainerError.Readonly, containerError(422, "This server is read-only.", ssh = true, reason = "readonly_preset"))
        assertEquals(ContainerError.Device, containerError(422, "Docker yok.", ssh = true, reason = "error"))
        assertEquals(ContainerError.Forbidden, containerError(403, "forbidden", ssh = true, reason = "forbidden"))
        assertEquals(ContainerError.Invalid, containerError(400, "invalid_request", ssh = true))
        assertEquals(ContainerError.Other, containerError(500, "", ssh = true))
        // The gateway's own words for a read-only refusal; nothing when it sent only the code.
        assertEquals("This server is read-only.", serverErrorText("This server is read-only.", null))
        assertEquals("Salt okunur.", serverErrorText("readonly_preset", "Salt okunur."))
        assertNull(serverErrorText("readonly_preset", null))
        assertNull(serverErrorText("", " "))
    }

    @Test
    fun buildsSubjectPaths() {
        val device = HostSubject.device("0B5A2C7E-1D3F-4A6B-8C9D-0E1F2A3B4C5D")
        assertFalse(device.isSsh)
        assertTrue(device.allowsActions)
        assertEquals("/api/devices/0b5a2c7e-1d3f-4a6b-8c9d-0e1f2a3b4c5d", device.basePath)
        assertEquals("/api/devices/0b5a2c7e-1d3f-4a6b-8c9d-0e1f2a3b4c5d/containers", hostPath(device.ref, "/containers"))

        val ssh = HostSubject.ssh("ssh-0123456789abcdef01234567")
        assertTrue(ssh.isSsh)
        assertTrue(ssh.allowsActions)
        assertEquals("/api/ssh-targets/ssh-0123456789abcdef01234567/services", hostPath(ssh.ref, "/services"))
        assertEquals(
            "/api/ssh-targets/ssh-0123456789abcdef01234567/containers/logs?daemon=system&container=abc&tail=300",
            hostPath(ssh.ref, "/containers/logs?" + containerLogsQuery("system", "abc", 300)),
        )
        // Loglar of a service: the same route as a device, under the SSH server's base path.
        assertEquals(
            "/api/ssh-targets/ssh-0123456789abcdef01234567/services/logs?unit=nginx.service&sinceMinutes=60&limit=200&level=error",
            hostPath(ssh.ref, "/services/logs?" + serviceLogsQuery("nginx.service", 60, ServiceLogLevel.Error)),
        )
        assertEquals(
            "/api/devices/0b5a2c7e-1d3f-4a6b-8c9d-0e1f2a3b4c5d/services/logs?unit=nginx.service&sinceMinutes=60&limit=200",
            hostPath(device.ref, "/services/logs?" + serviceLogsQuery("nginx.service", 60, ServiceLogLevel.All)),
        )
        // The encoded form round-trips (the screen keeps it across rotation).
        assertEquals(ssh.ref, PermissionRef.decode(ssh.ref.encode()))
        assertEquals(device.ref, PermissionRef.decode(device.ref.encode()))

        // Ids the server would refuse build no path.
        assertNull(hostPath(PermissionRef(PermissionKind.Ssh, "ssh-XYZ"), "/containers"))
        assertNull(hostPath(PermissionRef(PermissionKind.Ssh, "../devices"), "/containers"))
        assertNull(hostPath(PermissionRef(PermissionKind.Device, "not-an-id"), "/services"))
    }

    @Test
    fun readsReadonlyPreset() {
        assertTrue(HostSubject.ssh("ssh-0123456789abcdef01234567", "readonly").readonly)
        assertFalse(HostSubject.ssh("ssh-0123456789abcdef01234567", "readonly").allowsActions)
        assertFalse(HostSubject.ssh("ssh-0123456789abcdef01234567", "approval").readonly)
        assertFalse(HostSubject.ssh("ssh-0123456789abcdef01234567", null).readonly)
        val targets = parseSshTargets(
            JSONObject(
                """{"items":[
                  {"target_id":"ssh-0123456789abcdef01234567","name":"web","preset":"readonly"},
                  {"target_id":"ssh-89abcdef0123456789abcdef","name":"db","preset":"approval"}
                ]}""",
            ),
        )
        assertTrue(sshReadonly(PermissionRef(PermissionKind.Ssh, "ssh-0123456789abcdef01234567"), targets))
        assertFalse(sshReadonly(PermissionRef(PermissionKind.Ssh, "ssh-89abcdef0123456789abcdef"), targets))
        assertFalse(sshReadonly(PermissionRef(PermissionKind.Ssh, "ssh-ffffffffffffffffffffffff"), targets))
        assertFalse(sshReadonly(PermissionRef(PermissionKind.Device, "ssh-0123456789abcdef01234567"), targets))
    }

    @Test
    fun subjectOfFleetItem() {
        val ssh = FleetItem("ssh-0123456789abcdef01234567", "web", "linux", null, true, null, null, kind = FleetKind.Ssh)
        assertEquals(PermissionRef(PermissionKind.Ssh, "ssh-0123456789abcdef01234567"), HostSubject.of(ssh).ref)
        assertTrue(showsHostButtons(ssh))
        assertFalse(showsProcessesButton(ssh))
        assertFalse(showsHostButtons(ssh.copy(online = false, status = FleetStatus.Offline)))
        val agent = FleetItem("0b5a2c7e-1d3f-4a6b-8c9d-0e1f2a3b4c5d", "pc", "linux", "1.0", true, null, null)
        assertEquals(PermissionKind.Device, HostSubject.of(agent).ref.kind)
        assertTrue(showsHostButtons(agent))
    }
}
