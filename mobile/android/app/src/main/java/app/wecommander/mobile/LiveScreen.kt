package app.wecommander.mobile

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SmallFloatingActionButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.launch

fun liveToneColor(tone: LiveTone): Color = when (tone) {
    LiveTone.Start -> Brand.Accent
    LiveTone.Success -> Brand.Success
    LiveTone.Danger -> Brand.Danger
    LiveTone.Warning -> Brand.Warning
    LiveTone.Muted -> Brand.Muted
    LiveTone.Update -> Brand.Accent
}

/**
 * Canlı Akış: what the AI does on the devices (and remote update steps), one terminal-like line
 * per event, newest at the top. The long poll runs only while this segment is shown and the app is in front.
 */
@Composable
fun LiveActivityScreen(state: UiState, monitor: MonitorState, live: LiveState, modifier: Modifier, model: AppModel) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { model.runLive() }
    }
    // Paused: the screen keeps what it showed; the model keeps buffering.
    var frozen by remember { mutableStateOf<List<LiveLine>?>(null) }
    var deviceFilter by rememberSaveable { mutableStateOf<String?>(null) }
    var errorsOnly by rememberSaveable { mutableStateOf(false) }
    val names = remember(state.devices, monitor.items) {
        monitor.items.associate { it.id.lowercase() to it.name } + state.devices.associate { it.id.lowercase() to it.name }
    }
    val pendingText = stringResource(R.string.live_approval_pending)
    val shown = frozen ?: live.lines
    val rows = remember(shown, deviceFilter, errorsOnly, names, pendingText) {
        newestFirst(filterLive(shown, deviceFilter, errorsOnly).map { formatLiveLine(it, names, pendingText) })
    }

    Column(modifier.fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TextButton(onClick = { frozen = if (frozen == null) live.lines else null }) {
                Text(stringResource(if (frozen == null) R.string.live_pause else R.string.live_resume))
            }
            TextButton(onClick = {
                model.clearLive()
                if (frozen != null) frozen = emptyList()
            }) { Text(stringResource(R.string.live_clear)) }
            FilterChip(selected = errorsOnly, onClick = { errorsOnly = !errorsOnly }, label = { Text(stringResource(R.string.live_errors_only)) })
        }
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            FilterChip(
                selected = deviceFilter == null, onClick = { deviceFilter = null },
                label = { Text(stringResource(R.string.live_all_devices)) },
            )
            state.devices.forEach { device ->
                FilterChip(
                    selected = deviceFilter.equals(device.id, ignoreCase = true),
                    onClick = { deviceFilter = device.id },
                    label = { Text(device.name) },
                )
            }
        }
        when {
            live.forbidden -> Notice(stringResource(R.string.live_forbidden), Brand.Warning)
            live.error != null -> Notice(stringResource(R.string.live_reconnecting, live.error), Brand.Warning)
        }
        LiveTerminal(rows, Modifier.weight(1f).fillMaxWidth().padding(start = 12.dp, end = 12.dp, top = 6.dp, bottom = 12.dp))
    }
}

@Composable
private fun Notice(text: String, color: Color) {
    Text(text, color = color, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
}

/**
 * Newest line first. Stays pinned to the top while the person is there; once they scrolled down,
 * new lines do not move the view and "↑ Yeni satırlar" brings them back to the top.
 */
@Composable
private fun LiveTerminal(rows: List<LiveRow>, modifier: Modifier) {
    val listState = rememberLazyListState()
    val atTop by remember {
        derivedStateOf { listState.firstVisibleItemIndex == 0 && listState.firstVisibleItemScrollOffset == 0 }
    }
    // Pinned unless the person scrolled away from the top. Decided when a scroll ends, not from
    // the layout: lines inserted above the first visible one would otherwise read as "scrolled".
    var pinned by remember { mutableStateOf(true) }
    LaunchedEffect(listState) {
        snapshotFlow { listState.isScrollInProgress }.collect { scrolling ->
            pinned = !scrolling && listState.firstVisibleItemIndex == 0 && listState.firstVisibleItemScrollOffset == 0
        }
    }
    val scope = rememberCoroutineScope()
    val newest = rows.firstOrNull()?.seq
    LaunchedEffect(newest) {
        if (pinned && rows.isNotEmpty()) listState.scrollToItem(0)
    }
    Box(modifier.background(Brand.Background, MaterialTheme.shapes.medium)) {
        if (rows.isEmpty()) {
            Text(
                stringResource(R.string.live_empty), color = Brand.Muted, fontFamily = FontFamily.Monospace, fontSize = 12.sp,
                modifier = Modifier.padding(12.dp),
            )
        }
        LazyColumn(Modifier.fillMaxSize(), state = listState, contentPadding = PaddingValues(10.dp)) {
            items(rows, key = { it.seq }) { row -> LiveRowText(row) }
        }
        if (!pinned && !atTop && rows.isNotEmpty()) {
            SmallFloatingActionButton(
                onClick = {
                    scope.launch {
                        listState.scrollToItem(0)
                        pinned = true
                    }
                },
                containerColor = Brand.Accent, contentColor = Brand.AccentInk,
                modifier = Modifier.align(Alignment.TopCenter).padding(10.dp),
            ) { Text(stringResource(R.string.live_new_lines), modifier = Modifier.padding(horizontal = 12.dp)) }
        }
    }
}

@Composable
private fun LiveRowText(row: LiveRow) {
    val color = liveToneColor(row.tone)
    Text(
        buildAnnotatedString {
            withStyle(SpanStyle(color = Brand.Muted)) { append(row.prefix) }
            append("  ")
            withStyle(SpanStyle(color = color)) { append(row.marker) }
            append(" ")
            withStyle(SpanStyle(color = if (row.tone == LiveTone.Start) Brand.Text else color)) { append(row.body) }
        },
        fontFamily = FontFamily.Monospace, fontSize = 12.sp, lineHeight = 16.sp,
        modifier = Modifier.fillMaxWidth().padding(vertical = 1.dp),
    )
}
