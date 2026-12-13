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
import androidx.compose.material3.RadioButton
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

private val AlertGap = 16.dp

private enum class AlertSegment { List, Endpoints, Settings }

/**
 * Alarmlar: the open and recently resolved alerts, (second segment) Uç noktalar — the endpoint checks —
 * and (third) the alert settings.
 */
@Composable
fun AlertsScreen(
    state: AlertsState,
    modifier: Modifier,
    model: AlertsModel,
    ui: UiState,
    endpoints: EndpointsState,
    endpointsModel: EndpointsModel,
    onOpen: (AlertItem) -> Unit,
    /** Geçmiş (INF-15) of the alert's device or SSH server, from its details. */
    onHistory: (PermissionRef) -> Unit = {},
) {
    var segment by rememberSaveable { mutableStateOf(AlertSegment.List) }
    LaunchedEffect(Unit) { if (state.settings == null) model.loadSettings() }
    // "Ayrıntılar" opens over the list (back and the top bar's refresh are MainActivity's).
    state.detailsFor?.let { item ->
        AlertDetailsScreen(item, state, modifier, onHistory)
        return
    }
    // An endpoint's details or the endpoint editor, also from an endpoint alert.
    if (endpoints.subScreen) {
        EndpointsOverlay(ui, endpoints, modifier, endpointsModel)
        return
    }
    Column(modifier.fillMaxSize()) {
        SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth().padding(horizontal = AlertGap, vertical = 8.dp)) {
            AlertSegment.entries.forEachIndexed { index, value ->
                SegmentedButton(
                    selected = segment == value,
                    onClick = { segment = value },
                    shape = SegmentedButtonDefaults.itemShape(index, AlertSegment.entries.size),
                ) {
                    Text(
                        stringResource(
                            when (value) {
                                AlertSegment.List -> R.string.tab_alerts
                                AlertSegment.Endpoints -> R.string.endpoints_title
                                AlertSegment.Settings -> R.string.alerts_settings_short
                            },
                        ),
                        maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
        when (segment) {
            AlertSegment.List -> AlertList(state, model, onOpen)
            AlertSegment.Endpoints -> EndpointsList(ui, endpoints, endpointsModel)
            AlertSegment.Settings -> AlertSettingsPane(state, model)
        }
    }
}

@Composable
private fun AlertList(state: AlertsState, model: AlertsModel, onOpen: (AlertItem) -> Unit) {
    val now = rememberNow()
    val context = LocalContext.current
    val texts = remember(context) { alertTexts(context) }
    val ago = agoTexts()
    if (!state.loaded) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
        return
    }
    val open = state.items.filter { it.isOpen }
    val resolved = state.items.filter { !it.isOpen }
    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(AlertGap),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        state.error?.let { error ->
            item { Text(error, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
        }
        if (open.isEmpty()) {
            item {
                Text(
                    stringResource(R.string.alerts_empty),
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    style = MaterialTheme.typography.bodyLarge,
                    modifier = Modifier.padding(vertical = 12.dp),
                )
            }
        }
        items(open, key = { it.id }) { item ->
            AlertCard(item, alertRuleText(item, texts), formatAgo(item.openedAt, now, ago), item.id in state.acknowledging, model, onOpen)
        }
        if (resolved.isNotEmpty()) {
            item {
                Text(
                    stringResource(R.string.alerts_resolved_recent),
                    style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(top = 8.dp),
                )
            }
            items(resolved, key = { it.id }) { item ->
                AlertCard(item, alertRuleText(item, texts), formatAgo(item.resolvedAt ?: item.updatedAt, now, ago), false, model, onOpen)
            }
        }
    }
}

@Composable
private fun AlertCard(
    item: AlertItem,
    text: String,
    ago: String?,
    acknowledging: Boolean,
    model: AlertsModel,
    onOpen: (AlertItem) -> Unit,
) {
    val color = when {
        !item.isOpen -> Brand.Success
        item.isCritical -> Brand.Danger
        else -> Brand.Warning
    }
    val openLabel = stringResource(R.string.alerts_open_device)
    Card(
        Modifier.fillMaxWidth().clickable(onClickLabel = openLabel, role = Role.Button) { onOpen(item) },
        shape = MaterialTheme.shapes.large,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
        border = BorderStroke(1.dp, if (item.isOpen) color.copy(alpha = 0.45f) else MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(AlertGap), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(10.dp).background(color, CircleShape))
                Spacer(Modifier.width(10.dp))
                Text(
                    item.targetName.ifEmpty { stringResource(R.string.unknown_device) },
                    style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
                ago?.let { Text(it, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant) }
            }
            Text(text, style = MaterialTheme.typography.bodyLarge)
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                Tag(stringResource(if (item.isCritical) R.string.alert_severity_critical else R.string.alert_severity_warning), warn = item.isCritical && item.isOpen)
                Tag(
                    when (item.state) {
                        "acknowledged" -> stringResource(R.string.alert_state_acknowledged)
                        "resolved" -> stringResource(R.string.alert_state_resolved)
                        else -> stringResource(R.string.alert_state_open)
                    },
                )
                Spacer(Modifier.weight(1f))
                TextButton(onClick = { model.openDetails(item) }) { Text(stringResource(R.string.alert_details)) }
                if (item.state == "open") {
                    OutlinedButton(onClick = { model.acknowledge(item) }, enabled = !acknowledging) {
                        Text(stringResource(R.string.alert_acknowledge))
                    }
                }
            }
            if (item.state == "acknowledged" && !item.acknowledgedBy.isNullOrEmpty()) {
                Text(
                    stringResource(R.string.alert_acknowledged_by, item.acknowledgedBy),
                    style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

// ---- Alarm ayarları ----

@Composable
fun alertRuleName(rule: String): String = when (rule) {
    "disk_full" -> stringResource(R.string.alert_rule_name_disk_full)
    "cpu_high" -> stringResource(R.string.alert_rule_name_cpu_high)
    "memory_high" -> stringResource(R.string.alert_rule_name_memory_high)
    "offline" -> stringResource(R.string.alert_rule_name_offline)
    "service_failed" -> stringResource(R.string.alert_rule_name_service_failed)
    "container_down" -> stringResource(R.string.alert_rule_name_container_down)
    "zombies" -> stringResource(R.string.alert_rule_name_zombies)
    "restart_failed" -> stringResource(R.string.alert_rule_name_restart_failed)
    "endpoint_down" -> stringResource(R.string.alert_rule_name_endpoint_down)
    "endpoint_slow" -> stringResource(R.string.alert_rule_name_endpoint_slow)
    "tls_expiry" -> stringResource(R.string.alert_rule_name_tls_expiry)
    "gpu_temp_high" -> stringResource(R.string.alert_rule_name_gpu_temp_high)
    "cpu_temp_high" -> stringResource(R.string.alert_rule_name_cpu_temp_high)
    else -> rule.replace('_', ' ')
}

private fun untilText(ms: Long): String =
    DateTimeFormatter.ofLocalizedDateTime(FormatStyle.SHORT).format(Instant.ofEpochMilli(ms).atZone(ZoneId.systemDefault()))

/** Sessize al: 1 h / 8 h / 24 h or "Özel" (hours); then [onMute] with minutes. */
private data class MuteAsk(val ref: PermissionRef?, val name: String?)

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AlertSettingsPane(state: AlertsState, model: AlertsModel) {
    val settings = state.settings
    if (settings == null) {
        Box(Modifier.fillMaxSize().padding(AlertGap), contentAlignment = Alignment.Center) {
            val error = state.settingsError
            if (error != null) Text(error, color = MaterialTheme.colorScheme.error) else CircularProgressIndicator()
        }
        return
    }
    val now = System.currentTimeMillis()
    val canEdit = settings.canEdit && !state.saving
    var muteAsk by remember { mutableStateOf<MuteAsk?>(null) }
    var targetKey by rememberSaveable { mutableStateOf<String?>(null) }
    val target = settings.targets.firstOrNull { it.ref?.encode() == targetKey }
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(AlertGap),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        state.settingsError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
        if (!settings.canEdit) {
            Text(stringResource(R.string.alerts_viewer_readonly), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }

        // My preferences: any member.
        SectionTitle(stringResource(R.string.alerts_my_preferences))
        val prefs = settings.preferences
        SwitchRow(stringResource(R.string.alerts_pref_push), stringResource(R.string.alerts_pref_push_help), prefs.push, !state.saving) {
            model.setPreferences(push = it)
        }
        SwitchRow(stringResource(R.string.alerts_pref_email), null, prefs.email, !state.saving) { model.setPreferences(email = it) }
        Text(stringResource(R.string.alerts_pref_min_severity))
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            FilterChip(
                selected = prefs.minSeverity == "warning", enabled = !state.saving,
                onClick = { model.setPreferences(minSeverity = "warning") },
                label = { Text(stringResource(R.string.alerts_pref_all_severities)) },
            )
            FilterChip(
                selected = prefs.minSeverity == "critical", enabled = !state.saving,
                onClick = { model.setPreferences(minSeverity = "critical") },
                label = { Text(stringResource(R.string.alerts_pref_critical_only)) },
            )
        }
        HorizontalDivider()

        // Mutes.
        SectionTitle(stringResource(R.string.alerts_mutes))
        val workspaceMuted = settings.workspaceMutedUntil?.takeIf { it > now }
        Text(
            if (workspaceMuted != null) stringResource(R.string.alerts_workspace_muted_until, untilText(workspaceMuted))
            else stringResource(R.string.alerts_workspace_not_muted),
            style = MaterialTheme.typography.bodyMedium,
        )
        if (settings.canEdit) {
            OutlinedButton(onClick = { muteAsk = MuteAsk(null, null) }, enabled = canEdit) {
                Text(stringResource(R.string.alerts_mute_workspace))
            }
        }
        val mutes = settings.mutes.filter { it.until > now }
        if (mutes.isEmpty()) {
            Text(stringResource(R.string.alerts_no_mutes), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        mutes.forEach { mute ->
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(
                        when {
                            mute.isWorkspace -> stringResource(R.string.alerts_whole_workspace)
                            mute.isEndpoint -> stringResource(R.string.alerts_mute_endpoint, mute.targetName.ifEmpty { stringResource(R.string.endpoints_gone) })
                            else -> mute.targetName.ifEmpty { stringResource(R.string.unknown_device) }
                        },
                    )
                    Text(
                        stringResource(R.string.alerts_muted_until, untilText(mute.until)),
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (settings.canEdit) {
                    TextButton(onClick = { model.unmute(mute) }, enabled = canEdit) { Text(stringResource(R.string.alerts_unmute)) }
                }
            }
        }
        HorizontalDivider()

        // Workspace rules.
        SectionTitle(stringResource(R.string.alerts_workspace_rules))
        settings.rules.forEach { rule ->
            RuleEditor(rule, null, canEdit, model)
        }
        HorizontalDivider()

        // One device or server.
        SectionTitle(stringResource(R.string.alerts_target_rules))
        if (settings.targets.isEmpty()) {
            Text(stringResource(R.string.alerts_no_targets), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        } else {
            var menu by remember { mutableStateOf(false) }
            Box {
                OutlinedButton(onClick = { menu = true }, modifier = Modifier.fillMaxWidth()) {
                    Text(
                        target?.name?.ifEmpty { null } ?: stringResource(R.string.alerts_pick_target),
                        maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    settings.targets.forEach { t ->
                        DropdownMenuItem(
                            text = {
                                Text(
                                    t.name.ifEmpty { t.ref?.id.orEmpty() } +
                                        if (t.hasOverrides) " · " + stringResource(R.string.alerts_source_target) else "",
                                )
                            },
                            onClick = { menu = false; targetKey = t.ref?.encode() },
                        )
                    }
                }
            }
            if (target != null) {
                val muted = target.mutedUntil?.takeIf { it > now }
                muted?.let {
                    Text(stringResource(R.string.alerts_muted_until, untilText(it)), style = MaterialTheme.typography.bodySmall, color = Brand.Warning)
                }
                if (settings.canEdit) {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = { muteAsk = MuteAsk(target.ref, target.name) }, enabled = canEdit) {
                            Text(stringResource(R.string.alerts_mute_target))
                        }
                        OutlinedButton(onClick = { model.resetTarget(target) }, enabled = canEdit && target.hasOverrides) {
                            Text(stringResource(R.string.alerts_reset_all))
                        }
                    }
                }
                target.rules.forEach { rule -> RuleEditor(rule, target.ref, canEdit, model) }
            }
        }
    }
    muteAsk?.let { ask ->
        MuteDialog(ask.name, onDismiss = { muteAsk = null }) { minutes ->
            muteAsk = null
            model.mute(ask.ref, minutes)
        }
    }
}

@Composable
private fun SectionTitle(text: String) {
    Text(text, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
}

@Composable
private fun SwitchRow(title: String, help: String?, checked: Boolean, enabled: Boolean, onChange: (Boolean) -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(title)
            help?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        }
        Switch(checked = checked, onCheckedChange = onChange, enabled = enabled)
    }
}

/** One rule: on/off, and (with a threshold) the threshold and samples; [ref] null for the workspace. */
@Composable
private fun RuleEditor(rule: AlertRuleView, ref: PermissionRef?, canEdit: Boolean, model: AlertsModel) {
    var threshold by remember(rule) { mutableStateOf(rule.threshold?.toLong()?.toString().orEmpty()) }
    var samples by remember(rule) { mutableStateOf(rule.samples?.toString().orEmpty()) }
    Card(
        Modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(alertRuleName(rule.rule), fontWeight = FontWeight.SemiBold)
                    Text(
                        stringResource(if (rule.severity == "critical") R.string.alert_severity_critical else R.string.alert_severity_warning) +
                            " · " + stringResource(
                                when (rule.source) {
                                    "target" -> R.string.alerts_source_target
                                    "workspace" -> R.string.alerts_source_workspace
                                    else -> R.string.alerts_source_default
                                },
                            ),
                        style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Switch(checked = rule.enabled, enabled = canEdit, onCheckedChange = { model.setRule(ref, rule.rule, enabled = it) })
            }
            if (rule.hasThreshold || rule.maxSamples > 1) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (rule.hasThreshold) {
                        OutlinedTextField(
                            value = threshold, onValueChange = { threshold = it.filter(Char::isDigit).take(6) },
                            label = {
                                Text(
                                    stringResource(
                                        when {
                                            rule.isTemperature -> R.string.alerts_threshold_celsius
                                            else -> when (rule.kind) {
                                                "percent" -> R.string.alerts_threshold_percent
                                                "ms" -> R.string.alerts_threshold_ms
                                                "days" -> R.string.alerts_threshold_days
                                                else -> R.string.alerts_threshold_count
                                            }
                                        },
                                    ),
                                )
                            },
                            enabled = canEdit, singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                            isError = threshold.isNotEmpty() && parseThreshold(threshold, rule) == null,
                            modifier = Modifier.weight(1f),
                        )
                    }
                    if (rule.maxSamples > 1) {
                        OutlinedTextField(
                            value = samples, onValueChange = { samples = it.filter(Char::isDigit).take(3) },
                            label = { Text(stringResource(R.string.alerts_samples)) },
                            enabled = canEdit, singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                            isError = samples.isNotEmpty() && parseSamples(samples, rule) == null,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
                val newThreshold = if (rule.hasThreshold) parseThreshold(threshold, rule) else null
                val newSamples = if (rule.maxSamples > 1) parseSamples(samples, rule) else null
                val thresholdChanged = rule.hasThreshold && newThreshold != null && newThreshold.toDouble() != rule.threshold
                val samplesChanged = rule.maxSamples > 1 && newSamples != null && newSamples != rule.samples
                val valid = (!rule.hasThreshold || newThreshold != null) && (rule.maxSamples <= 1 || newSamples != null)
                if (canEdit) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(
                            onClick = {
                                model.setRule(
                                    ref, rule.rule,
                                    threshold = if (thresholdChanged) newThreshold.toDouble() else null,
                                    samples = if (samplesChanged) newSamples else null,
                                )
                            },
                            enabled = valid && (thresholdChanged || samplesChanged),
                        ) { Text(stringResource(R.string.alerts_save)) }
                        if (ref != null && rule.source == "target") {
                            TextButton(onClick = { model.resetRule(ref, rule.rule) }) { Text(stringResource(R.string.alerts_reset)) }
                        }
                    }
                }
            } else if (canEdit && ref != null && rule.source == "target") {
                TextButton(onClick = { model.resetRule(ref, rule.rule) }) { Text(stringResource(R.string.alerts_reset)) }
            }
        }
    }
}

/** Sessize al: 1 h / 8 h / 24 h or "Özel" (hours). Also used for one endpoint check ([help] says what a mute does there). */
@Composable
internal fun MuteDialog(name: String?, onDismiss: () -> Unit, help: String? = null, onMute: (Int) -> Unit) {
    var choice by remember { mutableIntStateOf(ALERT_MUTE_CHOICES.first()) }
    var custom by remember { mutableStateOf("") }
    val customMinutes = customMuteMinutes(custom)
    val labels = mapOf(
        60 to stringResource(R.string.alerts_mute_1h),
        480 to stringResource(R.string.alerts_mute_8h),
        1_440 to stringResource(R.string.alerts_mute_24h),
    )
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(name?.let { stringResource(R.string.alerts_mute_title_target, it) } ?: stringResource(R.string.alerts_mute_title_workspace)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(help ?: stringResource(R.string.alerts_mute_help), style = MaterialTheme.typography.bodySmall)
                ALERT_MUTE_CHOICES.forEach { minutes ->
                    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth().clickable { choice = minutes }) {
                        RadioButton(selected = choice == minutes, onClick = { choice = minutes })
                        Text(labels[minutes].orEmpty())
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth().clickable { choice = 0 }) {
                    RadioButton(selected = choice == 0, onClick = { choice = 0 })
                    Text(stringResource(R.string.alerts_mute_custom))
                }
                if (choice == 0) {
                    OutlinedTextField(
                        value = custom, onValueChange = { custom = it.take(6) },
                        label = { Text(stringResource(R.string.alerts_mute_custom_hours)) },
                        singleLine = true, isError = custom.isNotEmpty() && customMinutes == null,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
                    )
                }
            }
        },
        confirmButton = {
            val minutes = if (choice == 0) customMinutes else choice
            TextButton(onClick = { minutes?.let(onMute) }, enabled = minutes != null) { Text(stringResource(R.string.alerts_mute)) }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.cancel)) } },
    )
}
