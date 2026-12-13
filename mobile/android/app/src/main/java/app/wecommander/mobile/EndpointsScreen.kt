package app.wecommander.mobile

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

private val EndpointGap = 16.dp

private fun endpointTime(ms: Long?): String =
    ms?.let { DateTimeFormatter.ofLocalizedDateTime(FormatStyle.SHORT).format(Instant.ofEpochMilli(it).atZone(ZoneId.systemDefault())) } ?: "—"

private fun stateColor(state: String): Color = when (state) {
    "up" -> Brand.Success
    "down" -> Brand.Danger
    else -> Color.Gray
}

@Composable
private fun kindText(kind: String): String = when (kind) {
    "tcp" -> "TCP"
    "tls" -> "TLS"
    else -> "HTTP"
}

@Composable
fun endpointStateText(state: String): String = stringResource(
    when (state) {
        "up" -> R.string.endpoints_state_up
        "down" -> R.string.endpoints_state_down
        "paused" -> R.string.endpoints_state_paused
        else -> R.string.endpoints_state_unknown
    },
)

@Composable
private fun intervalText(seconds: Int): String = when (seconds) {
    60 -> stringResource(R.string.endpoints_every_minute)
    3600 -> stringResource(R.string.endpoints_every_hour)
    else -> stringResource(R.string.endpoints_every_minutes, (seconds / 60).toString())
}

@Composable
private fun resultErrorText(error: String?): String = when (error) {
    null, "" -> ""
    "timeout" -> stringResource(R.string.endpoints_error_timeout)
    "dns", "dns_failed", "not_found" -> stringResource(R.string.endpoints_error_dns)
    "refused", "connection_refused" -> stringResource(R.string.endpoints_error_refused)
    "tls_untrusted" -> stringResource(R.string.endpoints_error_tls_untrusted)
    "tls_failed", "tls_error" -> stringResource(R.string.endpoints_error_tls)
    "unexpected_status", "status" -> stringResource(R.string.endpoints_error_status)
    "content_missing", "content_mismatch", "contains" -> stringResource(R.string.endpoints_error_contains)
    "too_many_redirects" -> stringResource(R.string.endpoints_error_redirects)
    "invalid_target" -> stringResource(R.string.endpoints_error_target)
    "agent_error" -> stringResource(R.string.endpoints_error_agent)
    "target_not_public" -> stringResource(R.string.endpoints_not_public)
    "agent_update_required" -> stringResource(R.string.endpoints_agent_update)
    "agent_offline", "device_offline", "device_not_found" -> stringResource(R.string.endpoints_error_offline)
    else -> error
}

/** "Başarılı · 182 ms · HTTP 200" or "Başarısız · Zaman aşımı". */
@Composable
private fun resultSummary(result: EndpointResult): String {
    val parts = mutableListOf(stringResource(if (result.ok) R.string.endpoints_result_ok else R.string.endpoints_result_failed))
    endpointLatencyText(result.latencyMs)?.let { parts += stringResource(R.string.endpoints_ms, it) }
    result.status?.let { parts += "HTTP $it" }
    resultErrorText(result.error).takeIf { it.isNotEmpty() }?.let { parts += it }
    return parts.joinToString(" · ")
}

@Composable
private fun tlsText(result: EndpointResult?, now: Long): String? {
    val days = tlsDaysLeft(result, now) ?: return null
    return if (days < 0) stringResource(R.string.endpoints_tls_expired) else stringResource(R.string.endpoints_tls_days_left, days.toString())
}

@Composable
private fun Dot(color: Color) {
    Box(Modifier.size(10.dp).background(color, CircleShape))
}

// ---- the list (the "Uç noktalar" segment of Alarmlar) ----

@Composable
fun EndpointsList(ui: UiState, state: EndpointsState, model: EndpointsModel) {
    LaunchedEffect(Unit) { model.runWhileShown() }
    val canEdit = canUpdateRole(ui.me?.role)
    val now = System.currentTimeMillis()
    val checks = sortEndpoints(state.checks)
    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(EndpointGap),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item(key = "head") {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    stringResource(R.string.endpoints_subtitle), style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (!canEdit) {
                    Text(stringResource(R.string.endpoints_read_only), style = MaterialTheme.typography.bodySmall, color = Brand.Warning)
                } else {
                    Button(
                        onClick = { model.startEdit(null) },
                        enabled = state.checks.size < ENDPOINT_MAX_CHECKS,
                        modifier = Modifier.fillMaxWidth(),
                    ) { Text(stringResource(R.string.endpoints_add)) }
                }
                state.message?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.primary) }
            }
        }
        when {
            !state.loaded -> item(key = "loading") {
                Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            }
            state.error != null && state.checks.isEmpty() -> item(key = "error") {
                Text(state.error, color = Brand.Warning, modifier = Modifier.padding(vertical = 24.dp))
            }
            else -> {
                state.error?.let { error -> item(key = "error") { Text(error, color = Brand.Warning, style = MaterialTheme.typography.bodySmall) } }
                if (checks.isEmpty()) {
                    item(key = "empty") {
                        Text(
                            stringResource(R.string.endpoints_empty), color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(vertical = 24.dp),
                        )
                    }
                }
                items(checks, key = { it.id }) { check -> EndpointCard(check, now) { model.openDetails(check.id) } }
            }
        }
    }
}

@Composable
private fun EndpointCard(check: EndpointCheck, now: Long, onOpen: () -> Unit) {
    val color = stateColor(check.state)
    Card(
        Modifier.fillMaxWidth().clickable(onClickLabel = stringResource(R.string.endpoints_details), role = Role.Button) { onOpen() },
        shape = MaterialTheme.shapes.large,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
        border = BorderStroke(1.dp, if (check.isDown) color.copy(alpha = 0.55f) else MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(EndpointGap), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Dot(color)
                Spacer(Modifier.width(10.dp))
                Text(
                    check.name, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
                if (check.isMuted(now)) {
                    Tag(stringResource(R.string.endpoints_muted_badge), warn = true)
                    Spacer(Modifier.width(6.dp))
                }
                Tag(kindText(check.kind))
            }
            Text(
                check.target, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace,
                color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
            val meta = mutableListOf(endpointStateText(check.state))
            endpointLatencyText(check.last?.latencyMs)?.let { meta += stringResource(R.string.endpoints_ms, it) }
            tlsText(check.last, now)?.let { meta += it }
            meta += stringResource(R.string.endpoints_uptime_24h, endpointUptimeText(check.uptime24h) ?: "—")
            Text(meta.joinToString(" · "), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            check.openAlert?.let { alert ->
                Text(
                    stringResource(R.string.endpoints_open_alert, alertRuleName(alert.rule)),
                    style = MaterialTheme.typography.labelMedium,
                    color = if (alert.severity == "critical") Brand.Danger else Brand.Warning,
                )
            }
        }
    }
}

// ---- over the list: the details, the editor ----

/** One check's details, or the editor (back and the top bar's refresh are MainActivity's). */
@Composable
fun EndpointsOverlay(ui: UiState, state: EndpointsState, modifier: Modifier, model: EndpointsModel) {
    val draft = state.editing
    if (draft != null) {
        EndpointEditor(ui, state, draft, modifier, model)
        return
    }
    EndpointDetails(ui, state, modifier, model)
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun EndpointDetails(ui: UiState, state: EndpointsState, modifier: Modifier, model: EndpointsModel) {
    val check = state.details
    if (check == null) {
        Box(modifier.fillMaxSize().padding(EndpointGap), contentAlignment = Alignment.Center) {
            if (!state.loaded || state.refreshing) CircularProgressIndicator()
            else Text(state.error ?: stringResource(R.string.endpoints_gone), color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        return
    }
    val canEdit = canUpdateRole(ui.me?.role)
    val now = System.currentTimeMillis()
    val busy = check.id in state.busy
    var confirmDelete by remember { mutableStateOf(false) }
    var askMute by remember { mutableStateOf(false) }
    val muted = check.isMuted(now)
    val deviceName = check.viaDeviceId?.let { id -> ui.devices.firstOrNull { it.id.equals(id, ignoreCase = true) }?.name ?: stringResource(R.string.unknown_device) }
    Column(
        modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(EndpointGap),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Dot(stateColor(check.state))
            Spacer(Modifier.width(10.dp))
            Text(endpointStateText(check.state), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
            Tag(kindText(check.kind))
        }
        Text(check.target, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodyMedium)
        val facts = listOf(
            deviceName?.let { stringResource(R.string.endpoints_via_device, it) } ?: stringResource(R.string.endpoints_via_gateway),
            intervalText(check.intervalSeconds),
            stringResource(R.string.endpoints_timeout_short, check.timeoutMs / 1000),
            stringResource(R.string.endpoints_uptime_24h, endpointUptimeText(check.uptime24h) ?: "—"),
        )
        Text(facts.joinToString(" · "), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        check.last?.let {
            Text(stringResource(R.string.endpoints_last_result, resultSummary(it)), style = MaterialTheme.typography.bodySmall)
        }
        check.openAlert?.let { alert ->
            Text(
                stringResource(R.string.endpoints_open_alert, alertRuleName(alert.rule)),
                color = if (alert.severity == "critical") Brand.Danger else Brand.Warning,
            )
        }
        if (muted) {
            Text(stringResource(R.string.endpoints_muted_until, endpointTime(check.mutedUntil)), color = Brand.Warning, style = MaterialTheme.typography.bodySmall)
        }
        state.message?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.primary) }
        if (canEdit) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Button(onClick = { model.runNow() }, enabled = !state.running) {
                    Text(stringResource(if (state.running) R.string.endpoints_trying else R.string.endpoints_run_now))
                }
                OutlinedButton(onClick = { model.setEnabled(check, !check.enabled) }, enabled = !busy) {
                    Text(stringResource(if (check.enabled) R.string.endpoints_pause else R.string.endpoints_resume))
                }
                if (muted && check.muteId != null) {
                    OutlinedButton(onClick = { model.unmute(check) }, enabled = !busy) { Text(stringResource(R.string.endpoints_unmute)) }
                } else {
                    OutlinedButton(onClick = { askMute = true }, enabled = !busy) { Text(stringResource(R.string.endpoints_mute)) }
                }
                OutlinedButton(onClick = { model.startEdit(check) }, enabled = !busy) { Text(stringResource(R.string.endpoints_edit)) }
                TextButton(onClick = { confirmDelete = true }, enabled = !busy) {
                    Text(stringResource(R.string.endpoints_delete), color = MaterialTheme.colorScheme.error)
                }
            }
        }
        state.runResult?.let {
            Text(stringResource(R.string.endpoints_run_result, resultSummary(it)), color = if (it.ok) Brand.Success else Brand.Danger)
        }

        // The certificate (kind tls and https URLs), from the newest result that has one.
        val tls = state.results.firstOrNull { it.tlsExpiresAt != null } ?: check.last?.takeIf { it.tlsExpiresAt != null }
        if (tls != null) {
            HorizontalDivider()
            Text(stringResource(R.string.endpoints_tls_title), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
            Text(stringResource(R.string.endpoints_tls_expires, endpointTime(tls.tlsExpiresAt)) + (tlsText(tls, now)?.let { " · $it" } ?: ""))
            tls.tlsSubject?.let { Text(stringResource(R.string.endpoints_tls_subject, it), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
            tls.tlsIssuer?.let { Text(stringResource(R.string.endpoints_tls_issuer, it), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }

        HorizontalDivider()
        Text(stringResource(R.string.endpoints_results), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            FilterChip(selected = state.resultsHours == 24, onClick = { model.setResultsHours(24) }, label = { Text(stringResource(R.string.endpoints_last_24h)) })
            FilterChip(
                selected = state.resultsHours == ENDPOINT_MAX_RESULT_HOURS, onClick = { model.setResultsHours(ENDPOINT_MAX_RESULT_HOURS) },
                label = { Text(stringResource(R.string.endpoints_last_7d)) },
            )
        }
        state.resultsError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
        when {
            state.resultsLoading && state.results.isEmpty() -> CircularProgressIndicator()
            state.results.isEmpty() -> Text(stringResource(R.string.endpoints_no_results), color = MaterialTheme.colorScheme.onSurfaceVariant)
            else -> state.results.forEach { r ->
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Dot(if (r.ok) Brand.Success else Brand.Danger)
                    Spacer(Modifier.width(8.dp))
                    Column {
                        Text(endpointTime(r.at), style = MaterialTheme.typography.labelMedium)
                        Text(resultSummary(r), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
        }
    }
    if (confirmDelete) {
        AlertDialog(
            onDismissRequest = { confirmDelete = false },
            title = { Text(stringResource(R.string.endpoints_delete_title, check.name)) },
            text = { Text(stringResource(R.string.endpoints_delete_help)) },
            confirmButton = {
                TextButton(onClick = { confirmDelete = false; model.delete(check) }) {
                    Text(stringResource(R.string.endpoints_delete), color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text(stringResource(R.string.cancel)) } },
        )
    }
    if (askMute) {
        MuteDialog(check.name, onDismiss = { askMute = false }, help = stringResource(R.string.endpoints_mute_help)) { minutes ->
            askMute = false
            model.mute(check, minutes)
        }
    }
}

@Composable
private fun problemText(problem: EndpointProblem, kind: String): String = when (problem) {
    EndpointProblem.Name -> stringResource(R.string.endpoints_problem_name, ENDPOINT_MAX_NAME.toString())
    EndpointProblem.Kind -> stringResource(R.string.endpoints_problem_kind)
    EndpointProblem.Target -> stringResource(
        when (kind) {
            "tcp" -> R.string.endpoints_problem_target_tcp
            "tls" -> R.string.endpoints_problem_target_tls
            else -> R.string.endpoints_problem_target_http
        },
    )
    EndpointProblem.Device -> stringResource(R.string.endpoints_problem_device)
    EndpointProblem.Interval -> stringResource(R.string.endpoints_problem_interval)
    EndpointProblem.Timeout -> stringResource(R.string.endpoints_problem_timeout)
    EndpointProblem.TlsWarn -> stringResource(R.string.endpoints_problem_tls_warn)
    EndpointProblem.Method -> stringResource(R.string.endpoints_problem_method)
    EndpointProblem.Expect -> stringResource(R.string.endpoints_problem_expect)
    EndpointProblem.Contains -> stringResource(R.string.endpoints_problem_contains, ENDPOINT_MAX_CONTAINS.toString())
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun EndpointEditor(ui: UiState, state: EndpointsState, draft: EndpointDraft, modifier: Modifier, model: EndpointsModel) {
    var timeoutText by remember(state.editingId) { mutableStateOf((draft.timeoutMs / 1000).toString()) }
    var tlsWarnText by remember(state.editingId) { mutableStateOf(draft.tlsWarnDays.toString()) }
    var codeText by remember(state.editingId) { mutableStateOf(draft.expectStatus.takeIf { it.all(Char::isDigit) } ?: "200") }
    var specificCode by remember(state.editingId) { mutableStateOf(draft.expectStatus !in ENDPOINT_EXPECT_CHOICES) }
    val devices = endpointViaDevices(ui.devices)
    val problem = draft.validate()
    val busy = state.saving || state.testing
    fun change(next: EndpointDraft) = model.updateDraft(next)
    Column(
        modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(EndpointGap),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        OutlinedTextField(
            value = draft.name, onValueChange = { change(draft.copy(name = it.take(ENDPOINT_MAX_NAME))) },
            label = { Text(stringResource(R.string.endpoints_name)) }, singleLine = true, modifier = Modifier.fillMaxWidth(),
        )
        Text(stringResource(R.string.endpoints_kind))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            ENDPOINT_KINDS.forEach { k ->
                FilterChip(selected = draft.kind == k, onClick = { change(draft.copy(kind = k)) }, label = { Text(kindText(k)) })
            }
        }
        OutlinedTextField(
            value = draft.target, onValueChange = { change(draft.copy(target = it.trim())) },
            label = { Text(stringResource(R.string.endpoints_target)) },
            placeholder = {
                Text(
                    when (draft.kind) {
                        "tcp" -> "db.example.com:5432"
                        "tls" -> "example.com:443"
                        else -> "https://example.com/health"
                    },
                )
            },
            singleLine = true, modifier = Modifier.fillMaxWidth(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
            isError = draft.target.isNotEmpty() && !endpointTargetValid(draft.kind, draft.target),
        )

        // Via: the gateway, or an online agent device (the check's current device stays listed when offline).
        Text(stringResource(R.string.endpoints_via))
        var menu by remember { mutableStateOf(false) }
        val currentDevice = draft.viaDeviceId?.takeIf { it.isNotEmpty() }
        val viaLabel = when {
            draft.viaDeviceId == null -> stringResource(R.string.endpoints_via_gateway_long)
            currentDevice == null -> stringResource(R.string.endpoints_problem_device)
            else -> {
                val known = ui.devices.firstOrNull { it.id.equals(currentDevice, ignoreCase = true) }
                stringResource(R.string.endpoints_via_device, known?.name ?: stringResource(R.string.unknown_device)) +
                    if (devices.none { it.id.equals(currentDevice, ignoreCase = true) }) stringResource(R.string.endpoints_offline_suffix) else ""
            }
        }
        Box {
            OutlinedButton(onClick = { menu = true }, modifier = Modifier.fillMaxWidth()) {
                Text(viaLabel, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                DropdownMenuItem(
                    text = { Text(stringResource(R.string.endpoints_via_gateway_long)) },
                    onClick = { menu = false; change(draft.copy(viaDeviceId = null)) },
                )
                devices.forEach { d ->
                    DropdownMenuItem(
                        text = { Text(stringResource(R.string.endpoints_via_device, d.name)) },
                        onClick = { menu = false; change(draft.copy(viaDeviceId = d.id)) },
                    )
                }
            }
        }
        Text(
            stringResource(if (draft.viaDeviceId == null) R.string.endpoints_via_gateway_help else R.string.endpoints_via_device_help),
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (devices.isEmpty()) {
            Text(stringResource(R.string.endpoints_no_devices), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }

        Text(stringResource(R.string.endpoints_interval))
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            ENDPOINT_INTERVALS.forEach { seconds ->
                FilterChip(
                    selected = draft.intervalSeconds == seconds, onClick = { change(draft.copy(intervalSeconds = seconds)) },
                    label = { Text(intervalText(seconds)) },
                )
            }
        }
        OutlinedTextField(
            value = timeoutText,
            onValueChange = {
                timeoutText = it.filter(Char::isDigit).take(2)
                change(draft.copy(timeoutMs = (timeoutText.toIntOrNull() ?: 0) * 1000))
            },
            label = { Text(stringResource(R.string.endpoints_timeout)) }, singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
            isError = problem == EndpointProblem.Timeout, modifier = Modifier.fillMaxWidth(),
        )

        if (draft.kind == "http") {
            HorizontalDivider()
            Text(stringResource(R.string.endpoints_http_options), fontWeight = FontWeight.SemiBold)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                listOf("GET", "HEAD").forEach { m ->
                    FilterChip(selected = draft.method == m, onClick = { change(draft.copy(method = m)) }, label = { Text(m) })
                }
            }
            Text(stringResource(R.string.endpoints_expect))
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilterChip(
                    selected = !specificCode && draft.expectStatus == "2xx",
                    onClick = { specificCode = false; change(draft.copy(expectStatus = "2xx")) },
                    label = { Text(stringResource(R.string.endpoints_expect_2xx)) },
                )
                FilterChip(
                    selected = !specificCode && draft.expectStatus == "2xx-3xx",
                    onClick = { specificCode = false; change(draft.copy(expectStatus = "2xx-3xx")) },
                    label = { Text(stringResource(R.string.endpoints_expect_2xx_3xx)) },
                )
                FilterChip(
                    selected = specificCode,
                    onClick = { specificCode = true; change(draft.copy(expectStatus = codeText)) },
                    label = { Text(stringResource(R.string.endpoints_expect_code)) },
                )
            }
            if (specificCode) {
                OutlinedTextField(
                    value = codeText,
                    onValueChange = { codeText = it.filter(Char::isDigit).take(3); change(draft.copy(expectStatus = codeText)) },
                    label = { Text(stringResource(R.string.endpoints_code)) }, singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    isError = problem == EndpointProblem.Expect, modifier = Modifier.fillMaxWidth(),
                )
            }
            OutlinedTextField(
                value = draft.contains, onValueChange = { change(draft.copy(contains = it.take(ENDPOINT_MAX_CONTAINS))) },
                label = { Text(stringResource(R.string.endpoints_contains)) }, singleLine = true, modifier = Modifier.fillMaxWidth(),
            )
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(stringResource(R.string.endpoints_follow_redirects), modifier = Modifier.weight(1f))
                Switch(checked = draft.followRedirects, onCheckedChange = { change(draft.copy(followRedirects = it)) })
            }
        }
        if (draft.checksTls) {
            OutlinedTextField(
                value = tlsWarnText,
                onValueChange = {
                    tlsWarnText = it.filter(Char::isDigit).take(2)
                    change(draft.copy(tlsWarnDays = tlsWarnText.toIntOrNull() ?: 0))
                },
                label = { Text(stringResource(R.string.endpoints_tls_warn)) }, singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                isError = problem == EndpointProblem.TlsWarn, modifier = Modifier.fillMaxWidth(),
            )
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(stringResource(R.string.endpoints_enabled), modifier = Modifier.weight(1f))
            Switch(checked = draft.enabled, onCheckedChange = { change(draft.copy(enabled = it)) })
        }
        HorizontalDivider()
        problem?.let { Text(problemText(it, draft.kind), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
        state.editError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Button(onClick = { model.save() }, enabled = problem == null && !busy) {
                Text(stringResource(if (state.saving) R.string.endpoints_saving else R.string.alerts_save))
            }
            OutlinedButton(onClick = { model.test() }, enabled = problem == null && !busy) {
                Text(stringResource(if (state.testing) R.string.endpoints_trying else R.string.endpoints_try))
            }
            TextButton(onClick = { model.cancelEdit() }) { Text(stringResource(R.string.cancel)) }
        }
        Text(stringResource(R.string.endpoints_try_help), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        state.testResult?.let { r ->
            val now = System.currentTimeMillis()
            Text(
                resultSummary(r) + (tlsText(r, now)?.let { " · $it" } ?: ""),
                color = if (r.ok) Brand.Success else Brand.Danger,
            )
        }
        state.testError?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    }
}
