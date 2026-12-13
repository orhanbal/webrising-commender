package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class OperationsTest {
    private val list = """
        {"items":[
          {"id":"01939a6e-0000-7000-8000-000000000001","deviceId":"7b0c1d2e-0000-4000-8000-000000000001","deviceName":"venture",
           "targetKind":"agent","actionKind":"process_exec","summary":"systemctl restart nginx","state":"UNKNOWN",
           "error":"device did not answer","requestedBy":"mcp:Claude","createdAt":"2026-12-12T10:00:00.000Z",
           "updatedAt":"2026-12-12T10:01:00.000Z","finishedAt":null},
          {"id":"01939a6f-0000-7000-8000-000000000002","deviceId":"ssh-0123456789abcdef01234567","deviceName":"web",
           "targetKind":"ssh","actionKind":"fs_delete","summary":"/var/tmp/x","state":"SUCCEEDED","error":null,
           "requestedBy":"owner@example.com","createdAt":"2026-12-12T11:00:00.000Z","updatedAt":"2026-12-12T11:00:02.000Z",
           "finishedAt":"2026-12-12T11:00:02.000Z"},
          {"id":"01939a6d-0000-7000-8000-000000000003","deviceId":null,"deviceName":null,"targetKind":"agent",
           "actionKind":"terminal_input","summary":"","state":"INTERRUPTED","error":null,"requestedBy":"app",
           "createdAt":"2026-12-01T09:00:00.000Z","updatedAt":"2026-12-01T09:05:00.000Z","finishedAt":"2026-12-01T09:05:00.000Z"},
          {"id":"01939a70-0000-7000-8000-000000000004","deviceId":"7b0c1d2e-0000-4000-8000-000000000001","deviceName":"venture",
           "targetKind":"agent","actionKind":"process_kill","summary":"pid 42","state":"RUNNING","error":null,"requestedBy":"app",
           "createdAt":"2026-12-12T12:00:00.000Z","updatedAt":"2026-12-12T12:00:00.000Z","finishedAt":null},
          {"id":"01939a71-0000-7000-8000-000000000005","deviceId":"7b0c1d2e-0000-4000-8000-000000000001","deviceName":"venture",
           "targetKind":"agent","actionKind":"process_exec","summary":"x","state":"NOT_EXECUTED_PROVEN","error":"not sent",
           "requestedBy":"app","createdAt":"2026-12-12T09:00:00.000Z","updatedAt":"2026-12-12T09:00:00.000Z",
           "finishedAt":"2026-12-12T09:00:00.000Z"},
          {"deviceName":"no id is skipped"}
        ],"observedAt":"2026-12-12T12:00:05.000Z"}
    """.trimIndent()

    private fun page() = parseOperationPage(JSONObject(list))

    @Test
    fun readsTheListNewestFirst() {
        val p = page()
        assertEquals(5, p.items.size)
        assertEquals(listOf("RUNNING", "SUCCEEDED", "UNKNOWN", "NOT_EXECUTED_PROVEN", "INTERRUPTED"), p.items.map { it.state })
        assertEquals(parseTime("2026-12-12T12:00:05Z"), p.observedAt)
        val unknown = p.items.first { it.state == "UNKNOWN" }
        assertEquals("venture", unknown.deviceName)
        assertEquals("process_exec", unknown.actionKind)
        assertEquals("systemctl restart nginx", unknown.summary)
        assertEquals("device did not answer", unknown.error)
        assertEquals("mcp:Claude", unknown.requestedBy)
        assertNull(unknown.finishedAt)
        assertNull(unknown.result)
        assertTrue(unknown.needsAttention)
        val ssh = p.items.first { it.state == "SUCCEEDED" }
        assertTrue(ssh.isSsh)
        assertEquals("ssh-0123456789abcdef01234567", ssh.deviceId)
        assertNull(ssh.error)
        val orphan = p.items.first { it.state == "INTERRUPTED" }
        assertNull(orphan.deviceId)
        assertNull(orphan.deviceName)
    }

    @Test
    fun mapsEveryStateToItsBadge() {
        assertEquals(OperationTone.Success, operationTone("SUCCEEDED"))
        assertEquals(OperationTone.Failed, operationTone("FAILED"))
        assertEquals(OperationTone.Attention, operationTone("UNKNOWN"))
        assertEquals(OperationTone.Attention, operationTone("INTERRUPTED"))
        assertEquals(OperationTone.NotRun, operationTone("NOT_EXECUTED_PROVEN"))
        assertEquals(OperationTone.NotRun, operationTone("DENIED"))
        listOf("APPROVED", "DISPATCHED", "ACCEPTED", "RUNNING").forEach { assertEquals(OperationTone.InProgress, operationTone(it)) }
        // A state from a newer server: neutral, never green.
        assertEquals(OperationTone.NotRun, operationTone("SOMETHING_NEW"))
    }

    @Test
    fun filtersAttentionRunningAndFinished() {
        val items = page().items
        assertEquals(5, filterOperations(items, OperationFilter.All).size)
        assertEquals(listOf("UNKNOWN", "INTERRUPTED"), filterOperations(items, OperationFilter.Attention).map { it.state })
        assertEquals(listOf("RUNNING"), filterOperations(items, OperationFilter.Running).map { it.state })
        assertEquals(listOf("SUCCEEDED", "NOT_EXECUTED_PROVEN", "INTERRUPTED"), filterOperations(items, OperationFilter.Finished).map { it.state })
        // UNKNOWN is neither running nor finished.
        assertFalse(operationMatches("UNKNOWN", OperationFilter.Running))
        assertFalse(operationMatches("UNKNOWN", OperationFilter.Finished))
    }

    @Test
    fun countsUnknownAndRecentInterruptedForTheBadge() {
        val items = page().items
        val now = parseTime("2026-12-12T12:00:00Z")
        // UNKNOWN + INTERRUPTED of 11 days ago (too old) → 1.
        assertEquals(1, operationAttentionCount(items, now))
        // Within 7 days the INTERRUPTED one counts too.
        assertEquals(2, operationAttentionCount(items, parseTime("2026-12-05T12:00:00Z")))
        assertEquals(0, operationAttentionCount(emptyList(), now))
    }

    @Test
    fun buildsThePaths() {
        assertEquals("/api/operations?limit=200", operationsPath())
        assertEquals(
            "/api/operations?limit=200&deviceId=7b0c1d2e-0000-4000-8000-000000000001",
            operationsPath("7B0C1D2E-0000-4000-8000-000000000001"),
        )
        assertEquals("/api/operations?limit=200&deviceId=ssh-0123456789abcdef01234567", operationsPath("ssh-0123456789abcdef01234567"))
        // An id the server would refuse is left out rather than sent.
        assertEquals("/api/operations?limit=200", operationsPath("../etc"))
        assertEquals("/api/operations?limit=1", operationsPath(null, 0))
        assertEquals("/api/operations/01939a6e-0000-7000-8000-000000000001", operationPath("01939A6E-0000-7000-8000-000000000001"))
        assertNull(operationPath("x/../y"))
    }

    @Test
    fun readsTheDetailWithMessageAndResult() {
        val d = parseOperationDetail(JSONObject("""
            {"item":{"id":"01939a6f-0000-7000-8000-000000000002","deviceId":"d","deviceName":"web","targetKind":"agent",
             "actionKind":"process_exec","summary":"uptime","state":"SUCCEEDED","error":null,"requestedBy":"app",
             "createdAt":"2026-12-12T11:00:00Z","updatedAt":"2026-12-12T11:00:02Z","finishedAt":"2026-12-12T11:00:02Z",
             "result":{"exitCode":0,"stdout":"up 3 days"},"message":"The operation succeeded."}}
        """.trimIndent()))!!
        assertEquals("The operation succeeded.", d.message)
        val result = d.result!!
        assertTrue(result.contains("\n"))
        assertEquals(0, JSONObject(result).getInt("exitCode"))
        assertEquals("up 3 days", JSONObject(result).getString("stdout"))
        // A viewer gets no result key; a null result is "no result".
        val viewer = parseOperationDetail(JSONObject("""{"item":{"id":"a","state":"FAILED","message":"The operation failed on the device."}}"""))!!
        assertNull(viewer.result)
        assertNull(parseOperationDetail(JSONObject("""{"item":{"id":"a","state":"FAILED","result":null}}"""))!!.result)
        assertNull(parseOperationDetail(JSONObject("{}")))
    }

    @Test
    fun boundsTheResult() {
        val long = "x".repeat(OPERATION_RESULT_MAX_CHARS + 50)
        val text = operationResultText(long)!!
        assertEquals(OPERATION_RESULT_MAX_CHARS + 2, text.length)
        assertTrue(text.endsWith("\n…"))
        assertEquals("plain", operationResultText("plain"))
        assertEquals("42", operationResultText(42))
        assertNull(operationResultText(JSONObject.NULL))
    }

    @Test
    fun everyOperationsTextIsTranslatedAndTheWarningsAreTheAgreedOnes() {
        val res = listOf("src/main/res", "app/src/main/res").map(::File).first { it.isDirectory }
        val names = Regex("""<string name="(operations_[a-z_]+)"""")
        val en = names.findAll(File(res, "values/strings.xml").readText()).map { it.groupValues[1] }.toSet()
        val trText = File(res, "values-tr/strings.xml").readText()
        val tr = names.findAll(trText).map { it.groupValues[1] }.toSet()
        assertTrue(en.size > 30)
        assertEquals(en, tr)
        assertTrue(trText.contains("Çalışmış olabilir; cihazı kontrol edin. Yeniden denemek yeni onay ister."))
        assertTrue(trText.contains("Ajan yeniden başladı; işlem kısmen çalışmış olabilir. Yeniden denemek yeni onay ister."))
        assertTrue(trText.contains("Çalışmadı; onay iade edildi."))
    }
}
