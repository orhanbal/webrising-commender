package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Locale

/** INF-14: GPUs and temperatures on the İzleme cards, the two temperature alert rules and the alarm details' columns. */
class GpuTemperatureTest {
    private val reply = """
        {"observedAt":"2026-12-12T12:00:00Z","items":[
          {"id":"a","name":"gpu-box","online":true,"status":"online","health":{"cpuPercent":40,
            "gpus":[{"index":1,"name":"NVIDIA GeForce RTX 4090","vendor":"nvidia","utilization":97,"memoryUsedMb":20480,"memoryTotalMb":24564,"temperatureC":96,"powerW":410.5},
                    {"index":0,"name":"NVIDIA GeForce RTX 4090","vendor":"nvidia","utilization":45.4,"memoryUsedMb":3276.8,"memoryTotalMb":24564,"temperatureC":71.6,"powerW":null},
                    {"index":2,"name":"","vendor":"other","utilization":null,"memoryUsedMb":null,"memoryTotalMb":null,"temperatureC":null,"powerW":null},
                    "junk"],
            "temperatures":{"cpuC":91.2}}},
          {"id":"b","name":"old","online":true,"status":"online","health":{"cpuPercent":5}},
          {"id":"c","name":"none","online":true,"status":"online","health":{"cpuPercent":5,"gpus":[],"temperatures":{"cpuC":null}}},
          {"id":"d","name":"gone","online":false,"status":"offline","health":{"gpus":[{"index":0,"name":"X","temperatureC":99}],"temperatures":{"cpuC":99}}}]}
    """.trimIndent()

    private fun items() = parseFleetHealth(JSONObject(reply))

    @Test
    fun readsGpusAndTemperatures() {
        val items = items()
        val health = items[0].health!!
        // Sorted by index; a non-object entry is skipped.
        assertEquals(listOf(0, 1, 2), health.gpus.map { it.index })
        val hot = health.gpus[1]
        assertEquals("NVIDIA GeForce RTX 4090", hot.name)
        assertEquals("nvidia", hot.vendor)
        assertEquals(97.0, hot.utilization!!, 0.0)
        assertEquals(20480.0, hot.memoryUsedMb!!, 0.0)
        assertEquals(24564.0, hot.memoryTotalMb!!, 0.0)
        assertEquals(96.0, hot.temperatureC!!, 0.0)
        assertEquals(410.5, hot.powerW!!, 0.0)
        assertNull(health.gpus[0].powerW)
        assertNull(health.gpus[2].name)
        assertEquals(91.2, health.cpuTemperatureC!!, 0.0)
        // An older agent sends neither: nothing, never a false 0.
        assertTrue(items[1].health!!.gpus.isEmpty())
        assertNull(items[1].health!!.cpuTemperatureC)
        assertTrue(items[2].health!!.gpus.isEmpty())
        assertNull(items[2].health!!.cpuTemperatureC)
    }

    @Test
    fun cardsShowTwoGpusThenPlusN() {
        val items = items()
        val (shown, more) = shownGpus(items[0])
        assertEquals(listOf(0, 1), shown.map { it.index })
        assertEquals(1, more)
        assertEquals("+1", moreGpusText(more))
        assertNull(moreGpusText(0))
        assertTrue(shownGpus(items[1]).first.isEmpty())
        // Offline: no GPU lines.
        assertTrue(shownGpus(items[3]).first.isEmpty())
    }

    @Test
    fun formatsVramTemperatureAndNames() {
        assertEquals("3.2 / 24.0 GB", formatVram(3276.8, 24564.0, Locale.US))
        assertEquals("3,2 / 24,0 GB", formatVram(3276.8, 24564.0, Locale.forLanguageTag("tr-TR")))
        assertEquals("8.0 GB", formatVram(null, 8192.0, Locale.US))
        assertNull(formatVram(null, null, Locale.US))
        assertEquals("72 °C", formatTemperature(71.6))
        assertNull(formatTemperature(null))
        assertNull(formatTemperature(Double.NaN))
        assertEquals("RTX 4090", gpuShortName(FleetGpu(0, "NVIDIA GeForce RTX 4090", "nvidia", null, null, null, null, null)))
        assertEquals("Radeon RX 7900 XTX", gpuShortName(FleetGpu(0, "AMD Radeon RX 7900 XTX", "amd", null, null, null, null, null)))
        assertEquals("Arc A770", gpuShortName(FleetGpu(0, "Intel(R) Arc(TM) A770", "intel", null, null, null, null, null)))
        assertEquals("GPU 2", gpuShortName(FleetGpu(2, null, "other", null, null, null, null, null)))
        assertTrue(gpuShortName(FleetGpu(0, "x".repeat(40), null, null, null, null, null, null)).length <= 24)
        val gpu = items()[0].health!!.gpus[0]
        assertEquals("RTX 4090 · 45% · 3.2 / 24.0 GB", gpuSummary(gpu, Locale.US))
    }

    @Test
    fun temperatureColours() {
        assertEquals(Level.Normal, gpuTempLevel(84.9))
        assertEquals(Level.Warning, gpuTempLevel(85.0))
        assertEquals(Level.Warning, gpuTempLevel(94.9))
        assertEquals(Level.Danger, gpuTempLevel(95.0))
        assertEquals(Level.Normal, gpuTempLevel(null))
        assertEquals(Level.Normal, cpuTempLevel(89.9))
        assertEquals(Level.Warning, cpuTempLevel(90.0))
        assertEquals(Level.Warning, cpuTempLevel(105.0))
        assertEquals(Level.Normal, cpuTempLevel(null))
    }

    private fun alert(rule: String, value: Double?) = AlertItem(
        id = "x", deviceId = "d1", sshTargetId = null, targetName = "gpu-box", rule = rule, subject = "",
        severity = "warning", state = "open", openedAt = 0L, acknowledgedAt = null, acknowledgedBy = null,
        resolvedAt = null, value = value, message = "", updatedAt = 0L,
    )

    @Test
    fun ruleTextsAndSettings() {
        val texts = AlertTexts(
            diskFull = "", cpuHigh = "", memoryHigh = "", offline = "", serviceFailed = "", containerDown = "", zombies = "",
            gpuTempHigh = "GPU sıcaklığı %1\$s °C", cpuTempHigh = "İşlemci sıcaklığı %1\$s °C",
        )
        assertEquals("GPU sıcaklığı 88 °C", alertRuleText(alert("gpu_temp_high", 87.6), texts, Locale.ROOT))
        assertEquals("İşlemci sıcaklığı 92 °C", alertRuleText(alert("cpu_temp_high", 92.0), texts, Locale.ROOT))
        assertEquals("GPU sıcaklığı ? °C", alertRuleText(alert("gpu_temp_high", null), texts, Locale.ROOT))
        assertEquals(AlertDestination.Monitor, alertDestination("gpu_temp_high"))
        assertTrue("gpu_temp_high" in ALERT_RULES && "cpu_temp_high" in ALERT_RULES)

        val settings = parseAlertSettings(
            JSONObject(
                """{"rules":[{"rule":"gpu_temp_high","severity":"warning","kind":"celsius","enabled":true,"threshold":85,"clearBelow":80,"samples":3,"source":"default"},
                            {"rule":"cpu_temp_high","severity":"warning","kind":"state","enabled":true,"threshold":90,"clearBelow":85,"samples":3,"source":"default"}],
                    "targets":[],"mutes":[],"preferences":{"push":true,"email":false,"minSeverity":"warning"},"canEdit":true}""",
            ),
        )
        val gpu = settings.rules.first { it.rule == "gpu_temp_high" }
        assertTrue(gpu.isTemperature)
        assertTrue(gpu.hasThreshold)
        assertEquals(60, gpu.maxSamples)
        assertEquals(ALERT_MIN_TEMPERATURE_C..ALERT_MAX_TEMPERATURE_C, gpu.thresholdRange)
        assertEquals(85.0, gpu.threshold!!, 0.0)
        assertEquals(90, parseThreshold("90", gpu))
        assertNull(parseThreshold("200", gpu))
        assertNull(parseThreshold("20", gpu))
        assertEquals(3, parseSamples("3", gpu))
        // Even when an unexpected kind comes, a temperature rule keeps its threshold.
        val cpu = settings.rules.first { it.rule == "cpu_temp_high" }
        assertTrue(cpu.hasThreshold)
        assertFalse(AlertRuleView("cpu_high", "warning", "percent", true, 90.0, 85.0, 5, "default").isTemperature)
        assertTrue(AlertRuleView("future_rule", "warning", "celsius", true, 80.0, null, 1, "default").isTemperature)
    }

    @Test
    fun alarmDetailsReadTheTemperatureColumns() {
        val c = parseIncidentContext(
            JSONObject(
                """{"target":{"kind":"device","id":"d1","name":"gpu-box"},
                    "metrics":{"samples":[{"at":"2026-12-12T11:38:00Z","cpu":12,"memory":40,"disk":50,"gpuTempMax":91.4,"gpuUtilMax":99,"gpuMemPct":80.5,"cpuTemp":72},
                                          {"at":"2026-12-12T11:39:00Z","cpu":13,"memory":41,"disk":50}]}}""",
            ),
        )
        val s = c.samples[0]
        assertEquals(91.4, s.gpuTempMax!!, 0.0)
        assertEquals(99.0, s.gpuUtilMax!!, 0.0)
        assertEquals(80.5, s.gpuMemPct!!, 0.0)
        assertEquals(72.0, s.cpuTemp!!, 0.0)
        assertNull(c.samples[1].gpuTempMax)
        assertTrue(hasGpuTemp(c.samples))
        assertTrue(hasCpuTemp(c.samples))
        assertFalse(hasGpuTemp(listOf(c.samples[1])))
        assertEquals("91", incidentTemperature(s.gpuTempMax))
        assertEquals("–", incidentTemperature(null))
    }
}
