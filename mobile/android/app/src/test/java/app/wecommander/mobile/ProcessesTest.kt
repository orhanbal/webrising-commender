package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Locale

class ProcessesTest {
    private val ago = AgoTexts("az önce", "%d dk önce", "%d sa önce", "%d gün önce")

    private fun process(pid: Long, name: String, cpu: Double? = null, memory: Long? = null, user: String? = null, start: Long? = 1_700_000_000) =
        ProcessInfo(pid, name, null, cpu, memory, user, start)

    @Test
    fun parsesTheServerReply() {
        val list = parseProcessList(
            JSONObject(
                """{"items":[
                  {"pid":42,"name":"nginx","exe":"/usr/sbin/nginx","cpu":12.5,"memory":10485760,"user":"www-data","startTime":1700000000},
                  {"pid":7,"name":"","exe":"C:\\Windows\\svchost.exe","cpu":0,"memory":0,"user":null,"startTime":1700000100}
                ],"cpuSampleMs":250,"observedAt":"2026-12-11T10:00:00.000Z"}""",
            ),
        )
        assertEquals(2, list.items.size)
        assertEquals(250L, list.cpuSampleMs)
        assertEquals("2026-12-11T10:00:00.000Z", list.observedAt)
        val nginx = list.items[0]
        assertEquals(42L, nginx.pid)
        assertEquals("nginx", nginx.label)
        assertEquals(12.5, nginx.cpu!!, 0.0)
        assertEquals(10_485_760L, nginx.memory)
        assertEquals("www-data", nginx.user)
        assertTrue(nginx.canKill)
        val svchost = list.items[1]
        assertEquals("svchost.exe", svchost.label)
        assertNull(svchost.user)
        assertEquals(0.0, svchost.cpu!!, 0.0)
    }

    @Test
    fun missingFieldsStayUnknownAndRowsWithoutPidAreSkipped() {
        val list = parseProcessList(JSONObject("""{"items":[{"name":"x"},{"pid":9},{"pid":"bad"},5,{"pid":1,"name":"init","cpu":null}]}"""))
        assertEquals(listOf(9L, 1L), list.items.map { it.pid })
        val bare = list.items[0]
        assertNull(bare.cpu)
        assertNull(bare.memory)
        assertNull(bare.startTime)
        assertEquals("PID 9", bare.label)
        assertFalse("no start time: the server would refuse", bare.canKill)
        assertFalse("PID 1 is never ended", list.items[1].canKill)
        assertNull(list.cpuSampleMs)
        assertTrue(parseProcessList(JSONObject("{}")).items.isEmpty())
    }

    @Test
    fun killBodyNamesTheExactRow() {
        val body = processKillBody(process(42, "nginx"))
        assertEquals(42L, body.getLong("pid"))
        assertEquals(1_700_000_000L, body.getLong("startTime"))
        assertEquals("nginx", body.getString("name"))
    }

    @Test
    fun sortsByCpuMemoryOrNameWithUnknownLast() {
        val items = listOf(
            process(1, "b", cpu = 5.0, memory = 100),
            process(2, "a", cpu = null, memory = null),
            process(3, "C", cpu = 50.0, memory = 50),
            process(4, "a", cpu = 5.0, memory = 300),
        )
        assertEquals(listOf(3L, 4L, 1L, 2L), sortProcesses(items, ProcessSort.Cpu).map { it.pid })
        assertEquals(listOf(4L, 1L, 3L, 2L), sortProcesses(items, ProcessSort.Memory).map { it.pid })
        assertEquals(listOf(2L, 4L, 1L, 3L), sortProcesses(items, ProcessSort.Name).map { it.pid })
        assertEquals(ProcessSort.Cpu, ProcessSort.parse(null))
        assertEquals(ProcessSort.Memory, ProcessSort.parse("Memory"))
    }

    @Test
    fun searchMatchesNameUserOrPid() {
        val items = listOf(process(101, "Nginx", user = "www-data"), process(2002, "postgres", user = "postgres"))
        assertEquals(listOf(101L), visibleProcesses(items, ProcessSort.Name, "NGI").map { it.pid })
        assertEquals(listOf(101L), visibleProcesses(items, ProcessSort.Name, "WWW").map { it.pid })
        assertEquals(listOf(2002L), visibleProcesses(items, ProcessSort.Name, "200").map { it.pid })
        assertEquals(2, visibleProcesses(items, ProcessSort.Name, "  ").size)
        assertTrue(visibleProcesses(items, ProcessSort.Name, "zzz").isEmpty())
    }

    @Test
    fun formatsCpuMemoryAndStart() {
        assertEquals("–", formatCpu(null))
        assertEquals("0.4%", formatCpu(0.42, Locale.US))
        assertEquals("0,0%", formatCpu(0.0, Locale.forLanguageTag("tr")))
        assertEquals("42%", formatCpu(42.4, Locale.US))
        assertEquals("–", formatMemory(null))
        assertEquals("10.0 MB", formatMemory(10_485_760, Locale.US))
        val now = 1_700_000_000_000L + 3 * 3_600_000L + 5_000
        assertEquals("3 sa önce", formatStarted(1_700_000_000, now, ago))
        assertNull(formatStarted(null, now, ago))
    }

    @Test
    fun classifiesErrors() {
        assertEquals(ProcessError.Offline, processError(409, "device_offline"))
        assertEquals(ProcessError.NotFound, processError(404, "device_not_found"))
        assertEquals(ProcessError.Forbidden, processError(403, "forbidden"))
        assertEquals(ProcessError.Device, processError(422, "process 42 is no longer the one that was listed"))
        assertEquals(ProcessError.Other, processError(500, ""))
    }

    @Test
    fun deviceErrorPrefersServerMessage() {
        val message = "Bu cihazın ajanı süreç sonlandırmayı güvenle yapamayacak kadar eski. Önce ajanı güncelleyin."
        assertEquals(ProcessError.Device, processError(422, "agent_update_required"))
        assertEquals(message, processErrorDetail("agent_update_required", message))
        assertEquals("agent_update_required", processErrorDetail("agent_update_required", null))
        assertEquals("agent_update_required", processErrorDetail("agent_update_required", "  "))
    }

    @Test
    fun killBlockedOnlyFromMonitorWithAnOldAgent() {
        assertTrue(processKillBlocked(openedFromMonitor = true, canEndProcesses = false))
        assertTrue(processKillBlocked(openedFromMonitor = true, canEndProcesses = null))
        assertFalse(processKillBlocked(openedFromMonitor = true, canEndProcesses = true))
        assertFalse(processKillBlocked(openedFromMonitor = false, canEndProcesses = false))
    }
}
