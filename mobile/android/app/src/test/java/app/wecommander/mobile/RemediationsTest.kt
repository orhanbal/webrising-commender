package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class RemediationsTest {
    private val hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

    private val list = """
        {"items":[
          {"id":"01939a6e-0000-7000-8000-000000000001","deviceId":"7b0c1d2e-0000-4000-8000-000000000001","deviceName":"venture",
           "targetKind":"agent","alertId":"01939a00-0000-7000-8000-0000000000aa","title":"Restart nginx","risk":"medium",
           "state":"PROPOSED","createdBy":"mcp:Claude","createdAt":"2026-12-13T10:00:00.000Z","expiresAt":"2026-12-14T10:00:00.000Z",
           "decidedBy":null,"finishedAt":null},
          {"id":"01939a6f-0000-7000-8000-000000000002","deviceId":"7b0c1d2e-0000-4000-8000-000000000001","deviceName":"venture",
           "targetKind":"agent","alertId":null,"title":"Clean /tmp","risk":"low","state":"SUCCEEDED","createdBy":"mcp:Claude",
           "createdAt":"2026-12-13T11:00:00.000Z","expiresAt":"2026-12-14T11:00:00.000Z","decidedBy":"owner@example.com",
           "finishedAt":"2026-12-13T11:05:00.000Z"},
          {"id":"01939a70-0000-7000-8000-000000000003","deviceId":null,"deviceName":null,"targetKind":"agent","alertId":null,
           "title":"Kill runaway","risk":"high","state":"RUNNING","createdBy":"mcp:Claude","createdAt":"2026-12-13T09:00:00.000Z",
           "expiresAt":"2026-12-14T09:00:00.000Z","decidedBy":"owner@example.com","finishedAt":null},
          {"title":"no id"}, 3
        ],"pendingCount":1,"observedAt":"2026-12-13T12:00:00.000Z"}
    """.trimIndent()

    private val detail = """
        {"item":{"id":"01939a6e-0000-7000-8000-000000000001","deviceId":"7b0c1d2e-0000-4000-8000-000000000001",
          "deviceName":"venture","targetKind":"agent","alertId":null,"title":"Restart nginx","risk":"high","state":"PARTIAL",
          "createdBy":"mcp:Claude","createdAt":"2026-12-13T10:00:00.000Z","expiresAt":"2026-12-14T10:00:00.000Z",
          "decidedBy":"owner@example.com","finishedAt":"2026-12-13T10:03:00.000Z",
          "diagnosis":"nginx is down after the config change.",
          "steps":[
            {"tool":"service_action","args":{"unit":"nginx","action":"restart"},"why":"bring it back","risk":"medium",
             "result":{"state":"SUCCEEDED","operationId":"01939a6e-0000-7000-8000-0000000000b1","error":null}},
            {"tool":"process_kill","args":{"pid":42,"signal":"KILL"},"why":"stuck worker","risk":"high",
             "result":{"state":"UNKNOWN","operationId":"01939a6e-0000-7000-8000-0000000000b2","error":"device did not answer"}},
            {"tool":"machine_power","args":{"action":"restart","confirm_name":"venture"},"why":"last resort","risk":"high",
             "result":{"state":"SKIPPED","operationId":null,"error":null}}
          ],
          "verify":[{"kind":"service_active","args":{"unit":"nginx"},"expect":"active","result":{"ok":false,"observed":"activeState failed"}},
                    {"kind":"disk_below","args":{"mount":"/","percent":90},"expect":"below"}],
          "waitSeconds":30,"stepsHash":"HASH","decidedAt":"2026-12-13T10:01:00.000Z","decisionReason":null,
          "startedAt":"2026-12-13T10:01:01.000Z","updatedAt":"2026-12-13T10:03:00.000Z","error":"step 2 uncertain",
          "message":"Some steps ran."}}
    """.trimIndent().replace("HASH", hash)

    private val now = parseTime("2026-12-13T12:00:00Z")

    @Test
    fun readsTheListNewestFirstWithThePendingCount() {
        val page = parseRemediationPage(JSONObject(list))
        assertEquals(listOf("SUCCEEDED", "PROPOSED", "RUNNING"), page.items.map { it.state })
        assertEquals(1, page.pendingCount)
        val proposed = page.items[1]
        assertEquals("venture", proposed.deviceName)
        assertEquals("01939a00-0000-7000-8000-0000000000aa", proposed.alertId)
        assertEquals("medium", proposed.risk)
        assertFalse(proposed.isDetail)
        assertNull(page.items[2].deviceName)
        assertEquals(now, page.observedAt)
        // Without pendingCount (never sent by this gateway, but safe): the PROPOSED ones.
        val bare = JSONObject(list).apply { remove("pendingCount") }
        assertEquals(1, parseRemediationPage(bare).pendingCount)
    }

    @Test
    fun readsTheDetailWithStepsChecksAndResults() {
        val item = parseRemediationDetail(JSONObject(detail))!!
        assertTrue(item.isDetail)
        assertEquals(hash, item.stepsHash)
        assertEquals(3, item.steps.size)
        assertEquals(listOf("unit" to "nginx", "action" to "restart"), item.steps[0].args)
        assertEquals(listOf("pid" to "42", "signal" to "KILL"), item.steps[1].args)
        assertEquals("SUCCEEDED", item.steps[0].result!!.state)
        assertTrue(item.steps[1].uncertain)
        assertTrue(item.anyStepUncertain)
        assertEquals("SKIPPED", item.steps[2].result!!.state)
        assertNull(item.steps[2].result!!.operationId)
        assertEquals(OperationTone.NotRun, remediationStepTone("SKIPPED"))
        assertEquals(OperationTone.Attention, remediationStepTone("UNKNOWN"))
        assertEquals(2, item.verify.size)
        assertFalse(item.verify[0].result!!.ok)
        assertEquals("activeState failed", item.verify[0].result!!.observed)
        assertNull(item.verify[1].result)
        assertEquals(listOf("mount" to "/", "percent" to "90"), item.verify[1].args)
        assertEquals(30, item.waitSeconds)
        assertEquals("step 2 uncertain", item.error)
        assertEquals("Some steps ran.", item.message)
        assertEquals(OperationTone.Attention, item.tone)
        assertEquals("unit: nginx · action: restart", remediationArgsText(item.steps[0].args))
    }

    @Test
    fun approveSendsTheHashOfTheDetailOnScreenOnlyWhileItWaits() {
        val partial = parseRemediationDetail(JSONObject(detail))!!
        assertFalse(canApproveRemediation(partial, now))
        val item = partial.copy(state = RemediationState.PROPOSED)
        assertTrue(canApproveRemediation(item, now))
        assertEquals("""{"stepsHash":"$hash"}""", remediationApproveBody(item).toString())
        val later = parseTime("2026-12-14T10:00:01Z")
        assertFalse(canApproveRemediation(item, later))
        assertFalse(canRejectRemediation(item, later))
        assertTrue(canRejectRemediation(item, now))
        // A list item has no steps on screen: no approve.
        val listItem = parseRemediationPage(JSONObject(list)).items.single { it.state == "PROPOSED" }
        assertFalse(canApproveRemediation(listItem, now))
        assertNull(remediationApproveBody(listItem))
        val bad = item.copy(stepsHash = "not-a-hash")
        assertFalse(canApproveRemediation(bad, now))
        assertNull(remediationApproveBody(bad))
    }

    @Test
    fun cancelWhileApprovedOrRunning() {
        val item = parseRemediationPage(JSONObject(list)).items.first()
        assertTrue(canCancelRemediation(item.copy(state = "APPROVED")))
        assertTrue(canCancelRemediation(item.copy(state = "RUNNING")))
        assertFalse(canCancelRemediation(item.copy(state = "VERIFYING")))
        assertFalse(canCancelRemediation(item.copy(state = "PROPOSED")))
    }

    @Test
    fun rejectBodyTrimsAndBoundsTheReason() {
        assertEquals("{}", remediationRejectBody("  ").toString())
        assertEquals("{}", remediationRejectBody(null).toString())
        assertEquals("""{"reason":"wrong unit"}""", remediationRejectBody(" wrong unit ").toString())
        assertEquals(500, remediationRejectBody("x".repeat(900)).getString("reason").length)
    }

    @Test
    fun pathsRefuseBadIds() {
        assertEquals("/api/remediations?limit=100", remediationsPath())
        assertEquals("/api/remediations/01939a6e-0000-7000-8000-000000000001", remediationPath("01939A6E-0000-7000-8000-000000000001"))
        assertNull(remediationPath("../devices"))
        assertEquals(
            "/api/remediations/01939a6e-0000-7000-8000-000000000001/approve",
            remediationActionPath("01939a6e-0000-7000-8000-000000000001", "approve"),
        )
        assertNull(remediationActionPath("01939a6e-0000-7000-8000-000000000001", "run"))
        assertEquals(
            "/api/devices/7b0c1d2e-0000-4000-8000-000000000001/operation-journal/reset",
            journalResetPath("7B0C1D2E-0000-4000-8000-000000000001"),
        )
        assertNull(journalResetPath("ssh-0123456789abcdef01234567"))
    }

    @Test
    fun filtersAndTones() {
        val items = parseRemediationPage(JSONObject(list)).items
        assertEquals(1, filterRemediations(items, RemediationFilter.Pending).size)
        assertEquals(1, filterRemediations(items, RemediationFilter.Running).size)
        assertEquals(1, filterRemediations(items, RemediationFilter.Finished).size)
        assertEquals(3, filterRemediations(items, RemediationFilter.All).size)
        assertEquals(OperationTone.Failed, remediationTone("VERIFY_FAILED"))
        assertEquals(OperationTone.InProgress, remediationTone("VERIFYING"))
        assertEquals(OperationTone.NotRun, remediationTone("EXPIRED"))
        assertEquals(OperationTone.Attention, remediationTone("PROPOSED"))
    }

    @Test
    fun readsTheJournalStateOfDevicesAndFleetItems() {
        val corrupt = Device.from(JSONObject("""{"id":"x","name":"a","online":true,"operationJournal":"corrupt"}"""))
        assertTrue(OperationJournal.isCorrupt(corrupt.operationJournal))
        val old = Device.from(JSONObject("""{"id":"x","name":"a","online":true}"""))
        assertNull(old.operationJournal)
        assertFalse(OperationJournal.isCorrupt(old.operationJournal))
        val fleet = FleetItem.from(JSONObject("""{"id":"x","name":"a","online":true,"operationJournal":"ok"}"""))
        assertEquals("ok", fleet.operationJournal)
        assertFalse(OperationJournal.isCorrupt(fleet.operationJournal))
    }

    @Test
    fun everyRemediationTextIsTranslated() {
        val res = listOf("src/main/res", "app/src/main/res").map(::File).first { it.isDirectory }
        val names = Regex("""<string name="((?:remediations|journal)_[a-z_]+)"""")
        val en = names.findAll(File(res, "values/strings.xml").readText()).map { it.groupValues[1] }.toSet()
        val trText = File(res, "values-tr/strings.xml").readText()
        val tr = names.findAll(trText).map { it.groupValues[1] }.toSet()
        assertTrue(en.size > 80)
        assertEquals(en, tr)
        // Every step tool and verify kind of docs/REMEDIATION.md has words.
        for (tool in listOf(
            "service_action", "docker_container_action", "server_restart_owner", "server_process_signal",
            "server_cleanup_run", "process_kill", "fs_delete", "scheduled_task_run_now", "machine_power",
        )) assertTrue(tool, "remediations_tool_$tool" in en)
        for (kind in listOf("service_active", "container_running", "disk_below", "endpoint_ok", "alert_resolved", "metric_below")) {
            assertTrue(kind, "remediations_check_$kind" in en)
        }
        for (state in listOf("proposed", "approved", "rejected", "expired", "cancelled", "running", "verifying", "succeeded", "failed", "partial", "verify_failed")) {
            assertTrue(state, "remediations_state_$state" in en)
        }
        assertTrue(trText.contains("Günlüğü sıfırla"))
    }

    @Test
    fun onlyAPersonWhoMayApproveSeesOnayla() {
        val pending = detail.replace("\"state\":\"PARTIAL\"", "\"state\":\"PROPOSED\"")
        // An operator: canApprove false hides Onayla; Reddet stays.
        val operatorView = parseRemediationDetail(JSONObject(pending).put("canApprove", false))!!
        assertFalse(operatorView.viewerCanApprove)
        assertFalse(canApproveRemediation(operatorView, now))
        assertTrue(canRejectRemediation(operatorView, now))
        val adminView = parseRemediationDetail(JSONObject(pending).put("canApprove", true))!!
        assertTrue(canApproveRemediation(adminView, now))
        // An older gateway sends no canApprove: nothing regresses.
        val older = parseRemediationDetail(JSONObject(pending))!!
        assertTrue(older.viewerCanApprove)
        assertTrue(canApproveRemediation(older, now))
        assertTrue(parseRemediationPage(JSONObject(list)).canApprove)
        assertFalse(parseRemediationPage(JSONObject(list).put("canApprove", false)).canApprove)
    }

    @Test
    fun theDeviceCardOpensTheListOfThatDevice() {
        assertEquals(
            "/api/remediations?limit=100&deviceId=7b0c1d2e-0000-4000-8000-000000000001",
            remediationsPath("7B0C1D2E-0000-4000-8000-000000000001"),
        )
        assertEquals("/api/remediations?limit=100&deviceId=ssh-0123456789abcdef01234567", remediationsPath("ssh-0123456789abcdef01234567"))
        assertEquals("/api/remediations?limit=100", remediationsPath("../devices"))
        assertEquals("/api/remediations?limit=100", remediationsPath(null))
    }
}
