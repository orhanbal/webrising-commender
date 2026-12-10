package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Locale

class MonitorTest {
    @Test
    fun rateIsDeltaPerSecondAndBlankWhenUnknown() {
        assertEquals(100.0, rate(1_000, 1_500, 5.0)!!, 0.0001)
        assertNull(rate(null, 1_500, 5.0))
        assertNull(rate(1_000, null, 5.0))
        assertNull(rate(1_000, 1_500, 0.0))
        assertNull(rate(2_000, 1_000, 5.0)) // counter reset after a reboot
    }

    @Test
    fun trackerIsBlankOnFirstPollThenComputesAndKeepsRateOnCachedReply() {
        val tracker = RateTracker()
        assertNull(tracker.update("a", 1_000, 2_000, 10_000))
        val second = tracker.update("a", 6_000, 2_500, 15_000)!!
        assertEquals(1_000.0, second.rxPerSecond!!, 0.0001)
        assertEquals(100.0, second.txPerSecond!!, 0.0001)
        // The server's cache returned the same sample again: keep the last rate.
        assertEquals(second, tracker.update("a", 6_000, 2_500, 15_000))
        tracker.forget("a")
        assertNull(tracker.update("a", 7_000, 3_000, 20_000))
        tracker.update("b", 1, 1, 1)
        tracker.retain(setOf("a"))
        assertNull(tracker.update("b", 2, 2, 2))
    }

    @Test
    fun bytesUptimeAndPercent() {
        assertEquals("512 B", formatBytes(512L, Locale.ROOT))
        assertEquals("1.5 KB", formatBytes(1_536L, Locale.ROOT))
        assertEquals("120 GB", formatBytes(120L * 1024 * 1024 * 1024, Locale.ROOT))
        assertEquals("1,5 KB", formatBytes(1_536L, Locale.forLanguageTag("tr")))
        assertEquals("0 B", formatBytes(-5L, Locale.ROOT))
        assertEquals("2.0 MB/s", formatRate(2.0 * 1024 * 1024, Locale.ROOT))
        assertNull(formatRate(null, Locale.ROOT))
        val tr = UptimeUnits("g", "sa", "dk")
        assertEquals("3 g 4 sa", formatUptime(3 * 86_400L + 4 * 3_600L + 59, tr))
        assertEquals("4 sa 12 dk", formatUptime(4 * 3_600L + 12 * 60L, tr))
        assertEquals("0 dk", formatUptime(30, tr))
        assertEquals("43%", formatPercent(42.6))
    }

    @Test
    fun percentLevels() {
        assertEquals(Level.Normal, percentLevel(null))
        assertEquals(Level.Normal, percentLevel(74.9))
        assertEquals(Level.Warning, percentLevel(75.0))
        assertEquals(Level.Danger, percentLevel(90.0))
        assertEquals(1f, barFraction(130.0), 0f)
        assertEquals(0f, barFraction(null), 0f)
    }

    @Test
    fun fleetHealthParses() {
        val items = parseFleetHealth(
            JSONObject(
                """{"observedAt":"2026-12-10T10:00:00Z","items":[
                {"id":"0f8fad5b-d9cb-469f-a165-70867728950e","name":"venture","platform":"linux","agentVersion":"1.0.2146","online":true,
                 "health":{"cpuPercent":12.5,"memoryPercent":75,"memoryTotalBytes":8000000000,"diskPercent":60,"diskMount":"/",
                 "diskTotalBytes":100,"diskAvailableBytes":40,"networkReceivedBytes":123,"networkTransmittedBytes":null,
                 "load1":0.5,"uptimeSeconds":3600,"processCount":200,"observedAt":"2026-12-10T10:00:00Z"},"error":null},
                {"id":"x","name":"mac","platform":null,"agentVersion":null,"online":true,"health":null,"error":"timeout"}]}""",
            ),
        )
        assertEquals(2, items.size)
        val health = items[0].health!!
        assertEquals(12.5, health.cpuPercent!!, 0.0)
        assertEquals(75.0, health.memoryPercent!!, 0.0)
        assertEquals(8_000_000_000L, health.memoryTotalBytes)
        assertEquals("/", health.diskMount)
        assertNull(health.networkTransmittedBytes)
        assertEquals("1.0.2146", items[0].agentVersion)
        assertNull(items[1].health)
        assertNull(items[1].platform)
        assertEquals("timeout", items[1].error)
    }

    @Test
    fun devicesReadUpdateFields() {
        val device = Device.from(
            JSONObject(
                """{"id":"a","name":"venture","online":true,"agent_version":"1.0.2100",
                "update_available":true,"update_via":"needs_root","update_requested_at":null}""",
            ),
        )
        assertEquals("1.0.2100", device.agentVersion)
        assertEquals(true, device.updateAvailable)
        assertEquals("needs_root", device.updateVia)
        assertNull(device.updateRequestedAt)
        assertTrue(showUpdateButton(device))
        val unknown = Device.from(JSONObject("""{"id":"b","name":"x","update_available":null}"""))
        assertNull(unknown.updateAvailable)
        assertFalse(showUpdateButton(unknown))
        val pending = device.copy(updateRequestedAt = "2026-12-10T10:00:00Z")
        assertFalse(showUpdateButton(pending))
        assertEquals(listOf(device), updatableDevices(listOf(device, pending, device.copy(id = "c", online = false), unknown)))
    }

    @Test
    fun updateOutcomesAndRoles() {
        assertEquals(UpdateOutcome.Requested, updateOutcome("requested"))
        assertEquals(UpdateOutcome.Started, updateOutcome("started"))
        assertEquals(UpdateOutcome.Failed, updateOutcome(null as String?))
        assertEquals(UpdateOutcome.NeedsRoot, updateOutcome(Api.Error.Http(409, "needs_root")))
        assertEquals(UpdateOutcome.Offline, updateOutcome(Api.Error.Http(409, "device_offline")))
        assertEquals(UpdateOutcome.Running, updateOutcome(Api.Error.Http(409, "update_running")))
        assertEquals(UpdateOutcome.Forbidden, updateOutcome(Api.Error.Http(403, "forbidden")))
        assertEquals(UpdateOutcome.Failed, updateOutcome(Api.Error.Http(422, "x")))
        assertTrue(canUpdateRole("owner"))
        assertTrue(canUpdateRole("admin"))
        assertTrue(canUpdateRole(""))
        assertFalse(canUpdateRole("viewer"))
    }

    private val texts = ProgressTexts(
        waitingApp = "Bu bilgisayardaki WECOMMANDER uygulamasının güncellemeyi alması bekleniyor…",
        starting = "Güncelleme başlatılıyor…",
        downloading = "Yeni sürüm indiriliyor…",
        installing = "Kuruluyor…",
        restarting = "Yeniden başlatılıyor…",
        done = "Güncellendi: %1${'$'}s → %2${'$'}s",
        doneShort = "Güncellendi.",
        appNotResponding = "Uygulama yanıt vermedi.",
        timeout = "Güncelleme 15 dakikada bitmedi.",
        failed = "Güncelleme başarısız: %1${'$'}s",
    )

    private fun progress(stage: String, percent: Int? = null, message: String? = null) = UpdateProgress(
        stage, percent, message, "2026-12-10T10:00:00Z", "2026-12-10T10:01:20Z", "1.0.2146", "1.0.2150",
    )

    @Test
    fun progressStatusTextForEachStage() {
        assertEquals(texts.waitingApp, updateStatusText(progress("waiting_app"), texts))
        assertEquals("Güncelleme başlatılıyor…", updateStatusText(progress("starting"), texts))
        assertEquals("Yeni sürüm indiriliyor… %42", updateStatusText(progress("downloading", 42), texts))
        assertEquals("Yeni sürüm indiriliyor…", updateStatusText(progress("downloading"), texts))
        assertEquals("Kuruluyor… %90", updateStatusText(progress("installing", 90), texts))
        assertEquals("Yeniden başlatılıyor…", updateStatusText(progress("restarting"), texts))
        assertEquals("Güncellendi: 1.0.2146 → 1.0.2150", updateStatusText(progress("done"), texts))
        assertEquals("Güncellendi.", updateStatusText(progress("done").copy(fromVersion = null), texts))
        assertEquals("Uygulama yanıt vermedi.", updateStatusText(progress("failed", message = "app_not_responding"), texts))
        assertEquals("Güncelleme 15 dakikada bitmedi.", updateStatusText(progress("failed", message = "timeout"), texts))
        assertEquals("Güncelleme başarısız: disk full", updateStatusText(progress("failed", message = "disk full"), texts))
    }

    @Test
    fun progressParsingFractionAndButton() {
        val json = JSONObject(
            """{"id":"a","name":"pc","online":true,"update_available":true,"update_requested_at":"2026-12-10T10:00:00Z",
               "update":{"stage":"downloading","percent":42.6,"message":null,"startedAt":"2026-12-10T10:00:00Z",
               "updatedAt":"2026-12-10T10:00:30Z","fromVersion":"1.0.2146","toVersion":null}}""",
        )
        val device = Device.from(json)
        val p = device.update!!
        assertEquals("downloading", p.stage)
        assertEquals(42, p.percent)
        assertNull(p.toVersion)
        assertTrue(p.running)
        assertEquals(0.42f, progressFraction(p)!!, 0.001f)
        assertNull(progressFraction(progress("starting")))
        assertEquals(1f, progressFraction(progress("done"))!!, 0f)
        assertFalse(showUpdateButton(device))
        assertTrue(showUpdateButton(device.copy(update = progress("failed", message = "timeout"), updateRequestedAt = null)))
        assertNull(Device.from(JSONObject("""{"id":"b","name":"x","update":null}""")).update)
        assertEquals(1, runningUpdateCount(listOf(p, progress("done"), null)))
        val newer = progress("installing").copy(updatedAt = "2026-12-10T10:05:00Z")
        assertEquals(newer, latestProgress(p, newer))
        assertEquals(newer, latestProgress(null, newer))
    }

    @Test
    fun elapsedTime() {
        val units = ElapsedUnits("sa", "dk", "sn")
        assertEquals("45 sn", formatElapsed(45_000, units))
        assertEquals("1 dk 20 sn", formatElapsed(80_000, units))
        assertEquals("1 sa 5 dk", formatElapsed(3_900_000, units))
        assertEquals("0 sn", formatElapsed(-5, units))
        // Finished: start to the last report; running: start to now.
        assertEquals(80_000L, updateElapsedMillis(progress("done"), 999_999_999_999))
        val start = parseTime("2026-12-10T10:00:00Z")
        assertEquals(10_000L, updateElapsedMillis(progress("downloading"), start + 10_000))
    }

    @Test
    fun oneUpdateControlFromTheServersFlag() {
        val base = Device.from(JSONObject("""{"id":"a","name":"mac","platform":"macos","agent_version":"1.0.5","online":true}"""))
        assertEquals(UpdateButton.Available, updateButton(base.copy(updateAvailable = true)))
        assertEquals(UpdateButton.UpToDate, updateButton(base.copy(updateAvailable = false)))
        assertEquals(UpdateButton.Hidden, updateButton(base.copy(updateAvailable = null)))
        assertEquals(UpdateButton.Hidden, updateButton(null))
        // Running: no button (the bar shows); a request without progress yet: "waiting" text.
        assertEquals(UpdateButton.Hidden, updateButton(base.copy(updateAvailable = true, update = progress("downloading", 40))))
        assertEquals(UpdateButton.Hidden, updateButton(base.copy(updateAvailable = true, updateRequestedAt = "2026-12-10T10:00:00Z")))
        // Done: back to the server's flag.
        assertEquals(UpdateButton.UpToDate, updateButton(base.copy(updateAvailable = false, update = progress("done"))))
        // Failed: "Güncelleme var" when a newer build is known, else "Tekrar dene".
        assertEquals(UpdateButton.Available, updateButton(base.copy(updateAvailable = true, update = progress("failed", message = "x"))))
        assertEquals(UpdateButton.Retry, updateButton(base.copy(updateAvailable = null, update = progress("failed", message = "x"))))
    }

    @Test
    fun updateFailuresAlwaysHaveAReason() {
        assertEquals("HTTP 422 · disk full", updateFailureReason(Api.Error.Http(422, "disk full")))
        assertEquals("HTTP 500", updateFailureReason(Api.Error.Http(500, "")))
        assertEquals("HTTP 401", updateFailureReason(Api.Error.Unauthorized))
        assertEquals("connect timed out", updateFailureReason(Api.Error.Network("connect timed out")))
        assertEquals("IllegalStateException", updateFailureReason(IllegalStateException()))
        assertEquals("HTTP 200 · status=queued", unexpectedUpdateReply("queued"))
        assertEquals("HTTP 200 · status=null", unexpectedUpdateReply(null))
    }
}
