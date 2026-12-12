package app.wecommander.mobile

import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle

private val TerminalText = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 12.sp, lineHeight = 15.sp, color = Color(0xFFE6E6E6))
private val TerminalBackground = Color(0xFF0C0C0C)

/**
 * Terminal (admin): a shell on the device or shared SSH server ([target]; there as the SSH user),
 * read by polling while shown. The output is plain text (colors and cursor moves are dropped); a
 * line is typed in the field and sent with Enter, and a row of keys sends Tab, Ctrl+C, Esc, arrows
 * and Ctrl+D. Leaving the screen ends the session.
 */
@Composable
fun TerminalScreen(target: PermissionRef, windows: Boolean, terminal: TerminalState, modifier: Modifier, workspace: DeviceWorkspace) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle, target) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { workspace.runTerminal(target) }
    }
    val activity = LocalActivity.current
    DisposableEffect(target) {
        // A rotation keeps the session; leaving the screen ends it.
        onDispose { if (activity?.isChangingConfigurations != true) workspace.closeTerminal() }
    }
    val current = terminal.ref == target
    var line by rememberSaveable { mutableStateOf("") }
    val send = {
        workspace.sendTerminal(terminalLine(line, windows))
        line = ""
    }

    Column(modifier.fillMaxSize().imePadding()) {
        BoxWithConstraints(Modifier.weight(1f).fillMaxWidth().background(TerminalBackground)) {
            val measurer = rememberTextMeasurer()
            val density = LocalDensity.current
            val cell = remember(measurer) { measurer.measure("M", TerminalText) }
            val pad = with(density) { 8.dp.toPx() }
            val (cols, rows) = terminalGrid(
                with(density) { maxWidth.toPx() } - 2 * pad, with(density) { maxHeight.toPx() } - 2 * pad,
                cell.size.width.toFloat(), with(density) { TerminalText.lineHeight.toPx() },
            )
            LaunchedEffect(target, cols, rows) { workspace.startTerminal(target, cols, rows) }

            val lines = if (current) terminal.lines else emptyList()
            val list = rememberLazyListState()
            LaunchedEffect(lines.size, lines.lastOrNull()) {
                if (lines.isNotEmpty()) list.scrollToItem(lines.size - 1)
            }
            SelectionContainer {
                LazyColumn(Modifier.fillMaxSize(), state = list, contentPadding = PaddingValues(8.dp)) {
                    itemsIndexed(lines) { _, text -> Text(text, style = TerminalText, softWrap = true) }
                }
            }
            when {
                !current || terminal.starting -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        CircularProgressIndicator()
                        Text(stringResource(R.string.terminal_starting), color = TerminalText.color)
                    }
                }
                terminal.closed -> Box(
                    Modifier.fillMaxWidth().align(Alignment.BottomCenter).background(MaterialTheme.colorScheme.surfaceContainerHigh)
                        .padding(12.dp),
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        Column(Modifier.weight(1f)) {
                            Text(stringResource(R.string.terminal_closed), style = MaterialTheme.typography.titleSmall)
                            terminal.error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = Brand.Warning) }
                        }
                        Button(onClick = { workspace.restartTerminal() }) { Text(stringResource(R.string.terminal_restart)) }
                    }
                }
                terminal.error != null -> Text(
                    terminal.error, style = MaterialTheme.typography.bodySmall, color = Brand.Warning,
                    modifier = Modifier.align(Alignment.BottomStart).background(TerminalBackground).padding(8.dp),
                )
            }
        }
        val enabled = current && terminal.sessionId != null && !terminal.closed
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 8.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            listOf(
                "Tab" to TerminalKeys.TAB,
                "Ctrl+C" to TerminalKeys.CTRL_C,
                "Esc" to TerminalKeys.ESC,
                "↑" to TerminalKeys.UP,
                "↓" to TerminalKeys.DOWN,
                "Ctrl+D" to TerminalKeys.CTRL_D,
            ).forEach { (label, bytes) ->
                OutlinedButton(
                    onClick = { workspace.sendTerminal(bytes) }, enabled = enabled,
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 2.dp), modifier = Modifier.height(34.dp),
                ) { Text(label, fontFamily = FontFamily.Monospace) }
            }
        }
        Row(Modifier.fillMaxWidth().padding(start = 8.dp, end = 4.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(
                value = line, onValueChange = { line = it }, singleLine = true, enabled = enabled,
                placeholder = { Text(stringResource(R.string.terminal_input_hint)) },
                textStyle = TextStyle(fontFamily = FontFamily.Monospace),
                keyboardOptions = KeyboardOptions(
                    capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, imeAction = ImeAction.Send,
                ),
                keyboardActions = KeyboardActions(onSend = { send() }),
                modifier = Modifier.weight(1f),
            )
            IconButton(onClick = { send() }, enabled = enabled) {
                Icon(Icons.AutoMirrored.Outlined.Send, stringResource(R.string.terminal_send))
            }
        }
    }
}
