package app.wecommander.mobile

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneOffset

class LiveTest {
    private val names = mapOf("11111111-1111-1111-1111-111111111111" to "laptop")
    private val utc = ZoneOffset.UTC

    private fun line(
        seq: Long, kind: String = "done", outcome: String? = null, summary: String? = "C:\\x.txt",
        duration: Long? = null, device: String? = "11111111-1111-1111-1111-111111111111",
    ) = LiveLine(seq, "2026-12-10T08:09:07Z", kind, null, device, "fs_read", outcome, null, summary, duration, null, null)

    private fun page(bootId: String?, last: Long, vararg seqs: Long) = LivePage(seqs.map { line(it) }, last, bootId)

    @Test
    fun parsesAPage() {
        val json = JSONObject(
            """{"items":[{"seq":12,"at":"2026-12-10T08:09:07Z","kind":"done","callId":null,"deviceId":null,
               "tool":"fs_read","outcome":"success","risk":"low","summary":"a","durationMs":120,"actor":"x","via":null}],
               "last":12,"bootId":"abc"}""",
        )
        val p = parseLivePage(json)
        assertEquals(12L, p.last)
        assertEquals("abc", p.bootId)
        assertEquals(120L, p.items.single().durationMs)
        assertNull(p.items.single().deviceId)
        assertEquals("success", p.items.single().outcome)
    }

    @Test
    fun cursorFollowsLastSeqAndSkipsRepeats() {
        val cursor = LiveCursor()
        assertEquals(0L, cursor.after)
        assertTrue(cursor.apply(page("a", 3, 1, 2, 3)))
        assertEquals(3L, cursor.after)
        assertTrue(cursor.apply(page("a", 4, 3, 4)))
        assertEquals(listOf(1L, 2L, 3L, 4L), cursor.lines.map { it.seq })
        // An empty reply (the long poll timed out) keeps the place.
        assertTrue(cursor.apply(LivePage(emptyList(), 4, "a")))
        assertEquals(4L, cursor.after)
        cursor.clear()
        assertTrue(cursor.lines.isEmpty())
        assertEquals(4L, cursor.after)
    }

    @Test
    fun newBootIdClearsAndRestartsFromZero() {
        val cursor = LiveCursor()
        cursor.apply(page("a", 50, 49, 50))
        assertFalse(cursor.apply(page("b", 2, 1, 2)))
        assertEquals(0L, cursor.after)
        assertTrue(cursor.lines.isEmpty())
        assertEquals("b", cursor.bootId)
        assertTrue(cursor.apply(page("b", 2, 1, 2)))
        assertEquals(listOf(1L, 2L), cursor.lines.map { it.seq })
        cursor.reset()
        assertNull(cursor.bootId)
        assertEquals(0L, cursor.after)
    }

    @Test
    fun keepsOnlyTheLastLines() {
        val cursor = LiveCursor(max = 3)
        cursor.apply(page("a", 5, 1, 2, 3, 4, 5))
        assertEquals(listOf(3L, 4L, 5L), cursor.lines.map { it.seq })
        assertEquals(1000, LIVE_MAX_LINES)
    }

    @Test
    fun formatsEachKindAndOutcome() {
        val start = formatLiveLine(line(1, kind = "start"), names, "onay bekliyor", utc)
        assertEquals("08:09:07  laptop          ▶ fs_read  C:\\x.txt", start.text)
        assertEquals(LiveTone.Start, start.tone)

        val ok = formatLiveLine(line(2, outcome = "success", duration = 120), names, "onay bekliyor", utc)
        assertEquals("✓", ok.marker)
        assertEquals("fs_read  120 ms", ok.body)
        assertEquals(LiveTone.Success, ok.tone)

        val error = formatLiveLine(line(3, outcome = "error"), names, "onay bekliyor", utc)
        assertEquals("✗", error.marker)
        assertEquals("fs_read  error: C:\\x.txt", error.body)
        assertEquals(LiveTone.Danger, error.tone)
        assertEquals(LiveTone.Danger, formatLiveLine(line(4, outcome = "denied"), names, "", utc).tone)

        val wait = formatLiveLine(line(5, outcome = "approval_pending"), names, "onay bekliyor", utc)
        assertEquals("⏸", wait.marker)
        assertEquals("fs_read  onay bekliyor", wait.body)
        assertEquals(LiveTone.Warning, wait.tone)

        val other = formatLiveLine(line(6, outcome = "cancelled"), names, "", utc)
        assertEquals("•", other.marker)
        assertEquals("fs_read cancelled", other.body)
        assertEquals(LiveTone.Muted, other.tone)
    }

    @Test
    fun deviceLabelAndPadding() {
        assertEquals("laptop", liveDeviceLabel("11111111-1111-1111-1111-111111111111", names))
        assertEquals("abcdef12", liveDeviceLabel("abcdef12-0000-0000-0000-000000000000", names))
        assertEquals("—", liveDeviceLabel(null, names))
        assertEquals(LIVE_DEVICE_WIDTH, padDevice("a").length)
        assertEquals("abcd…", padDevice("abcdefgh", 5))
        assertEquals("--:--:--", liveTime(null, utc))
    }

    @Test
    fun filters() {
        val lines = listOf(line(1, kind = "start"), line(2, outcome = "error"), line(3, outcome = "success", device = "other"))
        assertEquals(listOf(2L), filterLive(lines, null, true).map { it.seq })
        assertEquals(listOf(3L), filterLive(lines, "OTHER", false).map { it.seq })
        assertEquals(3, filterLive(lines, null, false).size)
    }

    @Test
    fun updateEventsAndUnknownKindsRender() {
        val step = line(20, kind = "event", outcome = "downloading", summary = "venture: yeni sürüm indiriliyor · %34")
            .copy(tool = "agent_update")
        val row = formatLiveLine(step, names, "onay bekliyor", utc)
        assertEquals("⬇", row.marker)
        assertEquals("venture: yeni sürüm indiriliyor · %34", row.body)
        assertEquals(LiveTone.Update, row.tone)
        assertTrue(row.prefix.contains("laptop"))
        assertEquals(LiveTone.Success, formatLiveLine(step.copy(outcome = "success"), names, "", utc).tone)
        val failed = step.copy(outcome = "error", summary = "content: güncelleme başarısız")
        assertEquals(LiveTone.Danger, formatLiveLine(failed, names, "", utc).tone)
        assertTrue(isLiveError(failed))
        assertFalse(isLiveError(step))
        // No summary: still a line.
        assertEquals("agent_update starting", formatLiveLine(step.copy(outcome = "starting", summary = null), names, "", utc).body)
        // A kind this app does not know yet: a plain line, never a crash.
        val odd = formatLiveLine(line(21, kind = "whatever", outcome = null, summary = "hi"), names, "", utc)
        assertEquals("•", odd.marker)
        assertEquals("fs_read  hi", odd.body)
        assertEquals(LiveTone.Muted, odd.tone)
        val parsed = parseLivePage(
            JSONObject("""{"items":[{"seq":5,"kind":"event","tool":"agent_update","outcome":"success","summary":"ok",
               "deviceId":"11111111-1111-1111-1111-111111111111","callId":null,"durationMs":null}],"last":5}"""),
        )
        assertEquals("event", parsed.items.single().kind)
        assertNull(parsed.items.single().durationMs)
    }

    @Test
    fun newestLineFirst() {
        val rows = listOf(1L, 2L, 3L).map { formatLiveLine(line(it, kind = "start"), names, "", utc) }
        assertEquals(listOf(3L, 2L, 1L), newestFirst(rows).map { it.seq })
    }
}
