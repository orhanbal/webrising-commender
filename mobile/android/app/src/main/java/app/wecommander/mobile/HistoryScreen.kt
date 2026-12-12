package app.wecommander.mobile

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextMeasurer
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.util.Locale

private val HistoryGap = 16.dp

/** Chart colours per series (the desktop apps' palette). */
private val HistoryPalette = listOf(
    Color(0xFF3B82F6), Color(0xFF10B981), Color(0xFFF59E0B), Color(0xFF8B5CF6), Color(0xFFEC4899),
    Color(0xFF06B6D4), Color(0xFFEF4444), Color(0xFF84CC16), Color(0xFF94A3B8),
)

private fun rangeLabel(range: String): Int = when (range) {
    "1h" -> R.string.history_range_1h
    "6h" -> R.string.history_range_6h
    "7d" -> R.string.history_range_7d
    "30d" -> R.string.history_range_30d
    "90d" -> R.string.history_range_90d
    "1y" -> R.string.history_range_1y
    else -> R.string.history_range_24h
}

private fun seriesLabel(series: String): Int? = when (series) {
    "cpu" -> R.string.history_series_cpu
    "mem" -> R.string.history_series_mem
    "disk" -> R.string.history_series_disk
    "load1" -> R.string.history_series_load
    "swap" -> R.string.history_series_swap
    "gpuTemp" -> R.string.history_series_gpu_temp
    "gpuUtil" -> R.string.history_series_gpu_util
    "gpuMem" -> R.string.history_series_gpu_mem
    "cpuTemp" -> R.string.history_series_cpu_temp
    else -> null
}

/**
 * Geçmiş (INF-15): the server's metric history of one device or shared SSH server as stacked line
 * charts (one per series it sends), with a range picker. Lines break at gaps, offline stretches are
 * shaded, and touching or dragging over a chart shows the value at that time on every chart.
 * Read-only; Yenile is the top bar's refresh and the pull-down.
 */
@Composable
fun HistoryScreen(ref: PermissionRef, state: HistoryState, modifier: Modifier, model: HistoryModel) {
    LaunchedEffect(ref) { model.open(ref) }
    val current = state.ref == ref
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val locale: Locale = LocalConfiguration.current.locales[0]
    // The touched time, shared by every chart; cleared when the data changes.
    var selected by remember(state.history) { mutableStateOf<Long?>(null) }
    Column(modifier.fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = HistoryGap, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            METRIC_RANGES.forEach { range ->
                FilterChip(
                    selected = state.range == range,
                    onClick = { model.setRange(range) },
                    label = { Text(stringResource(rangeLabel(range))) },
                )
            }
        }
        PullToRefreshBox(
            isRefreshing = current && state.loading && state.history != null,
            onRefresh = { model.refresh() },
            modifier = Modifier.weight(1f).fillMaxWidth(),
        ) {
            val history = state.history
            val error = state.error
            when {
                !current || (history == null && error == null) -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator()
                }
                history == null || history.points.isEmpty() || history.series.isEmpty() -> LazyColumn(
                    Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(HistoryGap),
                ) {
                    item {
                        Text(
                            error ?: stringResource(R.string.history_empty),
                            color = if (error != null) MaterialTheme.colorScheme.error else muted,
                        )
                    }
                }
                else -> {
                    val window = metricWindow(history, System.currentTimeMillis())
                    val offline = metricOfflineSpans(history)
                    LazyColumn(
                        Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(start = HistoryGap, end = HistoryGap, bottom = HistoryGap),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        item(key = "legend") {
                            Text(
                                stringResource(R.string.history_legend_offline) +
                                    if (history.series.any { metricMaxSeriesOf(it) != null }) " · " + stringResource(R.string.history_legend_max) else "",
                                style = MaterialTheme.typography.bodySmall, color = muted,
                            )
                            error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
                        }
                        items(history.series, key = { it }) { series ->
                            val color = HistoryPalette[history.series.indexOf(series) % (HistoryPalette.size - 1)]
                            HistoryChart(history, series, color, window, offline, locale, selected) { selected = it }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun HistoryChart(
    history: MetricHistory,
    series: String,
    color: Color,
    window: Pair<Long, Long>,
    offline: List<MetricSpan>,
    locale: Locale,
    selected: Long?,
    onSelect: (Long?) -> Unit,
) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    val grid = MaterialTheme.colorScheme.outlineVariant
    val measurer = rememberTextMeasurer()
    val axis = remember(history, series) { metricAxis(history, series) }
    val segments = remember(history, series) { metricSegments(history, series) }
    val maxSeries = metricMaxSeriesOf(series)
    val maxSegments = remember(history, maxSeries) { maxSeries?.let { metricSegments(history, it) }.orEmpty() }
    val point = selected?.let { metricNearest(history, it) }
    val readout = if (point != null) {
        val value = metricValueText(series, point[series], locale)
        buildString {
            append(metricPointTime(point.t, history.range, history.stepSeconds)).append(" · ").append(value)
            maxSeries?.let { m -> point[m]?.let { append(' ').append(stringResource(R.string.history_point_max, metricValueText(series, it, locale))) } }
            if ((point.online ?: 1.0) < 0.5) append(" · ").append(stringResource(R.string.history_point_offline))
        }
    } else stringResource(R.string.history_latest, metricValueText(series, metricLatest(history, series), locale))
    Card(
        Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.large,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(
                seriesLabel(series)?.let { stringResource(it) } ?: series,
                style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold,
            )
            Text(readout, style = MaterialTheme.typography.labelMedium, color = muted, maxLines = 1)
            val labelStyle = TextStyle(fontSize = 10.sp, color = muted)
            Canvas(
                Modifier
                    .fillMaxWidth()
                    .height(150.dp)
                    .pointerInput(history, window) {
                        detectTapGestures(onTap = { onSelect(timeAt(it.x, size.width.toFloat(), window)) })
                    }
                    .pointerInput(history, window) {
                        detectHorizontalDragGestures(
                            onDragStart = { onSelect(timeAt(it.x, size.width.toFloat(), window)) },
                            onDragEnd = {},
                        ) { change, _ -> onSelect(timeAt(change.position.x, size.width.toFloat(), window)) }
                    },
            ) {
                drawChart(
                    history, series, window, offline, axis, segments, maxSegments, color, grid, muted,
                    measurer, labelStyle, locale, point,
                )
            }
        }
    }
}

private const val PlotLeftDp = 40f
private const val PlotRightDp = 6f
private const val PlotTopDp = 6f
private const val PlotBottomDp = 20f

/** The time under [x] (px) on a chart [width] px wide. */
private fun androidx.compose.ui.unit.Density.timeAt(x: Float, width: Float, window: Pair<Long, Long>): Long {
    val left = PlotLeftDp.dp.toPx()
    val plot = (width - left - PlotRightDp.dp.toPx()).coerceAtLeast(1f)
    val f = ((x - left) / plot).coerceIn(0f, 1f)
    return window.first + ((window.second - window.first) * f).toLong()
}

private fun DrawScope.drawChart(
    history: MetricHistory,
    series: String,
    window: Pair<Long, Long>,
    offline: List<MetricSpan>,
    axis: Pair<Double, Double>,
    segments: List<MetricSegment>,
    maxSegments: List<MetricSegment>,
    color: Color,
    grid: Color,
    muted: Color,
    measurer: TextMeasurer,
    labelStyle: TextStyle,
    locale: Locale,
    point: MetricPoint?,
) {
    val left = PlotLeftDp.dp.toPx()
    val right = size.width - PlotRightDp.dp.toPx()
    val top = PlotTopDp.dp.toPx()
    val bottom = size.height - PlotBottomDp.dp.toPx()
    if (right - left < 10f || bottom - top < 10f) return
    val span = (window.second - window.first).coerceAtLeast(1L).toDouble()
    fun x(t: Long): Float = left + ((t - window.first) / span).coerceIn(0.0, 1.0).toFloat() * (right - left)
    fun y(v: Double): Float {
        val f = ((v - axis.first) / (axis.second - axis.first).coerceAtLeast(1e-9)).coerceIn(0.0, 1.0)
        return bottom - f.toFloat() * (bottom - top)
    }

    // Offline stretches, shaded under everything.
    offline.forEach { s ->
        val x0 = x(s.from)
        val x1 = maxOf(x(s.to), x0 + 2f)
        drawRect(Color(0x3094A3B8), topLeft = Offset(x0, top), size = Size(x1 - x0, bottom - top))
    }

    // Grid lines and the value axis.
    listOf(0.0, 0.5, 1.0).forEach { f ->
        val v = axis.first + f * (axis.second - axis.first)
        val yy = y(v)
        drawLine(grid, Offset(left, yy), Offset(right, yy), strokeWidth = if (f == 0.0) 1.dp.toPx() else 0.5.dp.toPx())
        val label = measurer.measure(metricValueText(series, v, locale), labelStyle)
        drawText(label, topLeft = Offset((left - 4.dp.toPx() - label.size.width).coerceAtLeast(0f), yy - label.size.height / 2f))
    }

    // Time axis in the viewer's time.
    val ticks = metricTicks(window.first, window.second, if (size.width < 500f) 3 else 4)
    ticks.forEachIndexed { i, t ->
        val label = measurer.measure(metricAxisText(t, history.range), labelStyle)
        val xx = x(t)
        val lx = when (i) {
            0 -> xx
            ticks.size - 1 -> xx - label.size.width
            else -> xx - label.size.width / 2f
        }
        drawText(label, topLeft = Offset(lx.coerceIn(0f, size.width - label.size.width), bottom + 4.dp.toPx()))
    }

    // The bucket maximum faintly, then the average; both break at gaps.
    drawSegments(maxSegments, color.copy(alpha = 0.35f), 1.dp.toPx(), ::x, ::y)
    drawSegments(segments, color, 1.8.dp.toPx(), ::x, ::y)

    // The touched point.
    if (point != null) {
        val px = x(point.t)
        drawLine(muted, Offset(px, top), Offset(px, bottom), strokeWidth = 1.dp.toPx())
        point[series]?.let { drawCircle(color, radius = 3.5.dp.toPx(), center = Offset(px, y(it))) }
    }
}

private fun DrawScope.drawSegments(segments: List<MetricSegment>, color: Color, width: Float, x: (Long) -> Float, y: (Double) -> Float) {
    segments.forEach { segment ->
        if (segment.points.size == 1) {
            val (t, v) = segment.points[0]
            drawCircle(color, radius = width * 1.2f, center = Offset(x(t), y(v)))
            return@forEach
        }
        val path = Path()
        segment.points.forEachIndexed { i, (t, v) -> if (i == 0) path.moveTo(x(t), y(v)) else path.lineTo(x(t), y(v)) }
        drawPath(path, color, style = Stroke(width = width, cap = StrokeCap.Round, join = StrokeJoin.Round))
    }
}
