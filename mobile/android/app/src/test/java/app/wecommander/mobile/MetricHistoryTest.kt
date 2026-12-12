package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.time.ZoneId
import java.time.ZoneOffset
import java.util.Locale

class MetricHistoryTest {
    // 5-minute buckets; 10:10 is missing (10 min > 1.5 × 5 min); 10:20 has no CPU; 10:25 and 10:30 mostly offline.
    private val reply = """
        {"target":{"kind":"ssh","id":"ssh-0123456789abcdef01234567","name":"web"},"range":"24h","stepSeconds":300,
         "from":"2026-12-11T12:00:00.000Z","to":"2026-12-12T12:00:00.000Z",
         "points":[
          {"t":"2026-12-12T10:00:00.000Z","online":1,"cpu":12.5,"cpuMax":30,"mem":40,"memMax":41,"disk":91.2,"load1":0.4,"swap":0,"gpuTemp":null,"gpuUtil":null,"gpuMem":null,"cpuTemp":55},
          {"t":"2026-12-12T10:05:00.000Z","online":1,"cpu":14,"cpuMax":22.1,"mem":41,"memMax":42,"disk":91.3,"load1":0.5,"swap":0,"gpuTemp":null,"gpuUtil":null,"gpuMem":null,"cpuTemp":56},
          {"t":"2026-12-12T10:15:00.000Z","online":1,"cpu":20,"cpuMax":25,"mem":42,"memMax":43,"disk":91.4,"load1":1.5,"swap":1,"gpuTemp":null,"gpuUtil":null,"gpuMem":null,"cpuTemp":58},
          {"t":"2026-12-12T10:20:00.000Z","online":0.8,"cpu":null,"cpuMax":null,"mem":43,"memMax":44,"disk":91.5,"load1":0.9,"swap":1,"gpuTemp":null,"gpuUtil":null,"gpuMem":null,"cpuTemp":null},
          {"t":"2026-12-12T10:25:00.000Z","online":0.2,"cpu":5,"cpuMax":5,"mem":44,"memMax":44,"disk":91.5,"load1":0.1,"swap":1,"gpuTemp":null,"gpuUtil":null,"gpuMem":null,"cpuTemp":50},
          {"t":"2026-12-12T10:30:00.000Z","online":0,"cpu":null,"cpuMax":null,"mem":null,"memMax":null,"disk":null,"load1":null,"swap":null,"gpuTemp":null,"gpuUtil":null,"gpuMem":null,"cpuTemp":null},
          {"t":"2026-12-12T10:35:00.000Z","online":1,"cpu":7,"cpuMax":9,"mem":45,"memMax":45,"disk":91.6,"load1":0.2,"swap":1,"gpuTemp":null,"gpuUtil":null,"gpuMem":null,"cpuTemp":51}
         ],
         "series":["cpu","mem","disk","load1","swap","cpuTemp","futureSeries"]}
    """.trimIndent()

    private fun history() = parseMetricHistory(JSONObject(reply))

    @Test
    fun readsTheReply() {
        val h = history()
        assertEquals("ssh", h.targetKind)
        assertEquals("web", h.targetName)
        assertEquals("24h", h.range)
        assertEquals(300, h.stepSeconds)
        assertEquals(parseTime("2026-12-11T12:00:00Z"), h.from)
        assertEquals(7, h.points.size)
        assertEquals(12.5, h.points[0]["cpu"])
        assertEquals(30.0, h.points[0]["cpuMax"])
        assertNull(h.points[3]["cpu"])
        assertEquals(0.2, h.points[4].online)
        // Only known series, in chart order; an unknown one in the list is ignored.
        assertEquals(listOf("cpu", "mem", "disk", "load1", "swap", "cpuTemp"), h.series)
    }

    @Test
    fun seriesComeFromThePointsWhenTheListIsMissing() {
        val h = parseMetricHistory(JSONObject("""{"range":"7d","points":[{"t":"2026-12-12T10:00:00Z","online":1,"cpu":1,"gpuTemp":70,"gpuUtil":null}]}"""))
        assertEquals(listOf("cpu", "gpuTemp"), h.series)
        val listed = parseMetricHistory(JSONObject("""{"range":"1h","points":[{"t":"2026-12-12T10:00:00Z","cpu":1}],"series":["cpu","mem"]}"""))
        assertEquals(listOf("cpu"), listed.series)
    }

    @Test
    fun fallsBackToTheRangeStepAndDefaultRange() {
        val h = parseMetricHistory(JSONObject("""{"range":"30d","points":[]}"""))
        assertEquals(6 * 3600, h.stepSeconds)
        assertTrue(h.points.isEmpty())
        assertTrue(h.series.isEmpty())
        assertEquals("24h", parseMetricHistory(JSONObject("""{"range":"2w"}""")).range)
        val sorted = parseMetricHistory(
            JSONObject("""{"range":"1h","points":[{"t":"2026-12-12T10:02:00Z","cpu":2},{"cpu":9},{"t":"2026-12-12T10:01:00Z","cpu":1}]}"""),
        )
        assertEquals(listOf(1.0, 2.0), sorted.points.map { it["cpu"] })
        assertEquals(60, sorted.stepSeconds)
    }

    @Test
    fun mapsRangesToStepsAndPaths() {
        assertEquals(listOf("1h", "6h", "24h", "7d", "30d", "90d", "1y"), METRIC_RANGES)
        assertEquals("24h", METRIC_DEFAULT_RANGE)
        assertEquals(listOf(60, 60, 300, 3600, 21600, 86400, 86400), METRIC_RANGES.map(::metricStepFor))
        assertEquals(365 * 86_400_000L, metricRangeMillis("1y"))
        assertTrue(metricShowsClock("24h"))
        assertTrue(!metricShowsClock("7d"))
        val device = PermissionRef(PermissionKind.Device, "3F2504E0-4F89-41D3-9A0C-0305E82C3301")
        assertEquals("/api/devices/3f2504e0-4f89-41d3-9a0c-0305e82c3301/metrics?range=7d", metricHistoryPath(device, "7d"))
        val ssh = PermissionRef(PermissionKind.Ssh, "ssh-0123456789abcdef01234567")
        assertEquals("/api/ssh-targets/ssh-0123456789abcdef01234567/metrics?range=1y", metricHistoryPath(ssh, "1y"))
        assertEquals("/api/ssh-targets/ssh-0123456789abcdef01234567/metrics?range=24h", metricHistoryPath(ssh, "2w"))
        assertNull(metricHistoryPath(PermissionRef(PermissionKind.Device, "../x"), "1h"))
        assertNull(metricHistoryPath(PermissionRef(PermissionKind.Ssh, "ssh-zz"), "1h"))
    }

    @Test
    fun breaksLinesAtGapsAndMissingValues() {
        val h = history()
        assertEquals(listOf(2, 1, 1, 1), metricSegments(h, "cpu").map { it.points.size })
        assertEquals(listOf(2, 3, 1), metricSegments(h, "mem").map { it.points.size })
        assertEquals(450_000L, metricGapLimit(300))
        assertTrue(metricSegments(h, "gpuTemp").isEmpty())
        val tight = parseMetricHistory(
            JSONObject(
                """{"range":"1h","stepSeconds":60,"points":[{"t":"2026-12-12T10:00:00Z","cpu":1},{"t":"2026-12-12T10:01:30Z","cpu":2},{"t":"2026-12-12T10:03:01Z","cpu":3}]}""",
            ),
        )
        assertEquals(listOf(2, 1), metricSegments(tight, "cpu").map { it.points.size })
    }

    @Test
    fun shadesMostlyOfflineBuckets() {
        val spans = metricOfflineSpans(history())
        assertEquals(listOf(MetricSpan(parseTime("2026-12-12T10:25:00Z"), parseTime("2026-12-12T10:35:00Z"))), spans)
    }

    @Test
    fun choosesAxes() {
        val h = history()
        assertEquals(0.0 to 100.0, metricAxis(h, "cpu"))
        assertEquals(0.0 to 100.0, metricAxis(h, "swap"))
        assertEquals(0.0 to 1.8, metricAxis(h, "load1"))
        assertEquals(40.0 to 70.0, metricAxis(h, "cpuTemp"))
        assertEquals(0.0 to 1.0, metricAxis(h, "gpuTemp"))
    }

    @Test
    fun findsTheNearestPointAndTicks() {
        val h = history()
        assertEquals(parseTime("2026-12-12T10:05:00Z"), metricNearest(h, parseTime("2026-12-12T10:09:00Z"))?.t)
        assertEquals(parseTime("2026-12-12T10:15:00Z"), metricNearest(h, parseTime("2026-12-12T10:11:00Z"))?.t)
        assertEquals(h.points.first(), metricNearest(h, 0L))
        assertEquals(h.points.last(), metricNearest(h, Long.MAX_VALUE))
        assertNull(metricNearest(MetricHistory(), 0L))
        val (from, to) = metricWindow(h, System.currentTimeMillis())
        assertEquals(24 * 3_600_000L, to - from)
        val ticks = metricTicks(from, to, 5)
        assertEquals(listOf(from, from + 6 * 3_600_000L, from + 12 * 3_600_000L, from + 18 * 3_600_000L, to), ticks)
        val bare = parseMetricHistory(
            JSONObject("""{"range":"1h","stepSeconds":60,"points":[{"t":"2026-12-12T10:00:00Z","cpu":1},{"t":"2026-12-12T10:10:00Z","cpu":1}]}"""),
        )
        val w = metricWindow(bare, System.currentTimeMillis())
        assertEquals(11 * 60_000L, w.second - w.first)
    }

    @Test
    fun formatsLabelsInTheViewersTimeAndValues() {
        val zone: ZoneId = ZoneOffset.ofHours(3)
        val at = parseTime("2026-12-12T22:30:00Z")
        assertEquals("01:30", metricAxisText(at, "24h", zone))
        assertEquals("13.12", metricAxisText(at, "7d", zone))
        assertEquals("13.12 01:30", metricPointTime(at, "7d", 3600, zone))
        assertEquals("13.12.2026", metricPointTime(at, "1y", 86_400, zone))
        assertEquals("42.5%", metricValueText("cpu", 42.5, Locale.US))
        assertEquals("%42,5", metricValueText("cpu", 42.5, Locale.forLanguageTag("tr-TR")))
        assertEquals("1.25", metricValueText("load1", 1.25, Locale.US))
        assertEquals("72 °C", metricValueText("gpuTemp", 72.4, Locale.US))
        assertEquals("–", metricValueText("cpu", null, Locale.US))
        assertEquals(7.0, metricLatest(history(), "cpu"))
        assertNull(metricLatest(history(), "gpuTemp"))
        assertEquals("cpuMax", metricMaxSeriesOf("cpu"))
        assertNull(metricMaxSeriesOf("disk"))
        assertTrue(isPercentSeries("gpuMem"))
        assertTrue(!isPercentSeries("load1"))
    }

    @Test
    fun opensFromAnAlertWithADeviceOrServer() {
        fun alert(json: String) = AlertItem.from(JSONObject(json))!!
        val base = """"rule":"cpu_high","severity":"warning","state":"open","openedAt":"2026-12-12T10:00:00Z","updatedAt":"2026-12-12T10:00:00Z""""
        assertEquals(
            PermissionRef(PermissionKind.Device, "3f2504e0-4f89-41d3-9a0c-0305e82c3301"),
            alertHistoryRef(alert("""{"id":"a","deviceId":"3f2504e0-4f89-41d3-9a0c-0305e82c3301",$base}""")),
        )
        assertEquals(
            PermissionRef(PermissionKind.Ssh, "ssh-0123456789abcdef01234567"),
            alertHistoryRef(alert("""{"id":"b","sshTargetId":"ssh-0123456789abcdef01234567",$base}""")),
        )
        assertNull(alertHistoryRef(alert("""{"id":"c","endpointCheckId":"e1","targetKind":"endpoint",$base}""")))
        assertNull(alertHistoryRef(alert("""{"id":"d",$base}""")))
    }

    @Test
    fun everyHistoryTextIsInBothLanguages() {
        val keys = Regex("<string name=\"(history_[a-z0-9_]+)\"")
        val en = keys.findAll(File("src/main/res/values/strings.xml").readText()).map { it.groupValues[1] }.toSet()
        val tr = keys.findAll(File("src/main/res/values-tr/strings.xml").readText()).map { it.groupValues[1] }.toSet()
        assertTrue(en.size >= 25)
        assertEquals(en, tr)
    }
}
