package app.wecommander.mobile

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Badge
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

private val RemediationsGap = 16.dp

private fun remediationTime(ms: Long?): String {
    if (ms == null || ms <= 0) return "–"
    val zone = ZoneId.systemDefault()
    val time = Instant.ofEpochMilli(ms).atZone(zone)
    return if (time.toLocalDate() == LocalDate.now(zone)) DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).format(time)
    else DateTimeFormatter.ofLocalizedDateTime(FormatStyle.SHORT).format(time)
}

@Composable
fun remediationStateText(state: String): String = when (state) {
    RemediationState.PROPOSED -> stringResource(R.string.remediations_state_proposed)
    RemediationState.APPROVED -> stringResource(R.string.remediations_state_approved)
    RemediationState.REJECTED -> stringResource(R.string.remediations_state_rejected)
    RemediationState.EXPIRED -> stringResource(R.string.remediations_state_expired)
    RemediationState.CANCELLED -> stringResource(R.string.remediations_state_cancelled)
    RemediationState.RUNNING -> stringResource(R.string.remediations_state_running)
    RemediationState.VERIFYING -> stringResource(R.string.remediations_state_verifying)
    RemediationState.SUCCEEDED -> stringResource(R.string.remediations_state_succeeded)
    RemediationState.FAILED -> stringResource(R.string.remediations_state_failed)
    RemediationState.PARTIAL -> stringResource(R.string.remediations_state_partial)
    RemediationState.VERIFY_FAILED -> stringResource(R.string.remediations_state_verify_failed)
    else -> state
}

/** A step's state: the operation states, and "Atlandı" for a step that never ran. */
@Composable
fun remediationStepStateText(state: String): String =
    if (state == RemediationState.SKIPPED) stringResource(R.string.remediations_step_skipped) else operationStateText(state)

@Composable
fun remediationRiskText(risk: String): String = when (risk) {
    "low" -> stringResource(R.string.remediations_risk_low)
    "medium" -> stringResource(R.string.remediations_risk_medium)
    "high" -> stringResource(R.string.remediations_risk_high)
    else -> risk
}

@Composable
fun remediationToolText(tool: String): String = when (tool) {
    "service_action" -> stringResource(R.string.remediations_tool_service_action)
    "docker_container_action" -> stringResource(R.string.remediations_tool_docker_container_action)
    "server_restart_owner" -> stringResource(R.string.remediations_tool_server_restart_owner)
    "server_process_signal" -> stringResource(R.string.remediations_tool_server_process_signal)
    "server_cleanup_run" -> stringResource(R.string.remediations_tool_server_cleanup_run)
    "process_kill" -> stringResource(R.string.remediations_tool_process_kill)
    "fs_delete" -> stringResource(R.string.remediations_tool_fs_delete)
    "scheduled_task_run_now" -> stringResource(R.string.remediations_tool_scheduled_task_run_now)
    "machine_power" -> stringResource(R.string.remediations_tool_machine_power)
    else -> tool
}

@Composable
fun remediationCheckText(kind: String): String = when (kind) {
    "service_active" -> stringResource(R.string.remediations_check_service_active)
    "container_running" -> stringResource(R.string.remediations_check_container_running)
    "disk_below" -> stringResource(R.string.remediations_check_disk_below)
    "endpoint_ok" -> stringResource(R.string.remediations_check_endpoint_ok)
    "alert_resolved" -> stringResource(R.string.remediations_check_alert_resolved)
    "metric_below" -> stringResource(R.string.remediations_check_metric_below)
    else -> kind
}

/** The warning of a run that did not end well, and of a step whose outcome is uncertain; null for the others. */
@Composable
fun remediationWarning(item: Remediation): String? {
    val state = when (item.state) {
        RemediationState.PARTIAL -> stringResource(R.string.remediations_warning_partial)
        RemediationState.VERIFY_FAILED -> stringResource(R.string.remediations_warning_verify_failed)
        RemediationState.FAILED -> stringResource(R.string.remediations_warning_failed)
        else -> null
    }
    val uncertain = if (item.anyStepUncertain) stringResource(R.string.remediations_warning_uncertain) else null
    return listOfNotNull(state, uncertain).joinToString(" ").ifEmpty { null }
}

@Composable
private fun riskColor(risk: String): Color = when (risk) {
    "high" -> Brand.Danger
    "medium" -> OperationOrange
    else -> MaterialTheme.colorScheme.outline
}

@Composable
private fun Pill(text: String, color: Color) {
    Text(
        text, style = MaterialTheme.typography.labelMedium, color = color,
        modifier = Modifier
            .background(color.copy(alpha = 0.16f), RoundedCornerShape(4.dp))
            .padding(horizontal = 8.dp, vertical = 2.dp),
    )
}

@Composable
private fun StateBadge(state: String) = Pill(remediationStateText(state), operationToneColor(remediationTone(state)))

/** The entry on the Onaylar screen: opens Öneriler, with the count of proposals that wait for a decision. */
@Composable
fun RemediationsEntry(pending: Int, onOpen: () -> Unit) {
    Card(
        Modifier.fillMaxWidth().clickable(onClick = onOpen),
        shape = MaterialTheme.shapes.large,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
        border = BorderStroke(1.dp, if (pending > 0) OperationOrange else MaterialTheme.colorScheme.outlineVariant),
    ) {
        Row(Modifier.padding(RemediationsGap), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(stringResource(R.string.remediations_title), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                Text(
                    if (pending > 0) stringResource(R.string.remediations_pending_count, pending) else stringResource(R.string.remediations_entry_hint),
                    style = MaterialTheme.typography.bodySmall,
                    color = if (pending > 0) OperationOrange else MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (pending > 0) Badge(containerColor = OperationOrange, contentColor = Color.Black) { Text(pending.toString()) }
        }
    }
}

/**
 * Öneriler (P6b): the AI's proposals, newest first, with a state badge and the filters; a tap
 * opens the details with Onayla / Reddet / İptal. [onApprove] runs after the dialog that lists the
 * steps (MainActivity adds the fingerprint check, then calls the model with the same details).
 */
@Composable
fun RemediationsScreen(
    state: RemediationsState,
    modifier: Modifier,
    model: RemediationsModel,
    onApprove: (Remediation) -> Unit,
    onAlert: (String) -> Unit,
    /** "Onayla ve kaldır" after its confirmation dialog (MainActivity adds the fingerprint check). */
    onApproveRemoval: (DeviceRemoval) -> Unit = { model.approveRemoval(it.id) },
) {
    if (state.detailsId != null) {
        RemediationDetailsScreen(state, modifier, model, onApprove, onAlert)
        return
    }
    Column(modifier.fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = RemediationsGap, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            RemediationFilter.entries.forEach { filter ->
                FilterChip(
                    selected = state.filter == filter,
                    onClick = { model.setFilter(filter) },
                    label = {
                        Text(
                            stringResource(
                                when (filter) {
                                    RemediationFilter.All -> R.string.operations_filter_all
                                    RemediationFilter.Pending -> R.string.remediations_filter_pending
                                    RemediationFilter.Running -> R.string.operations_filter_running
                                    RemediationFilter.Finished -> R.string.operations_filter_finished
                                },
                            ),
                        )
                    },
                )
            }
        }
        PullToRefreshBox(
            isRefreshing = state.loading && state.loaded,
            onRefresh = { model.refresh() },
            modifier = Modifier.weight(1f).fillMaxWidth(),
        ) {
            val shown = state.shown
            when {
                !state.loaded && state.error == null -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                else -> LazyColumn(
                    Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(RemediationsGap),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    // The device-removal proposals belong to the list of every device.
                    val removals = if (state.deviceId == null) state.removals.filter { it.pending } else emptyList()
                    if (removals.isNotEmpty()) {
                        item(key = "removals-title") {
                            Text(stringResource(R.string.removals_title), style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                        }
                        state.removalError?.let { error ->
                            item(key = "removals-error") { Text(error, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium) }
                        }
                        items(removals, key = { "removal-" + it.id }) { removal ->
                            DeviceRemovalCard(removal, state.canApproveRemovals, state.removalBusy, onApproveRemoval) { reason ->
                                model.rejectRemoval(removal.id, reason)
                            }
                        }
                    }
                    state.error?.let { error ->
                        item { Text(error, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium) }
                    }
                    if (state.loaded && shown.isEmpty() && !(state.items.isEmpty() && removals.isNotEmpty())) {
                        item {
                            Text(
                                stringResource(if (state.items.isEmpty()) R.string.remediations_empty else R.string.remediations_empty_filter),
                                color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodyLarge,
                                modifier = Modifier.fillMaxWidth().padding(vertical = 32.dp),
                            )
                        }
                    }
                    items(shown, key = { it.id }) { item ->
                        RemediationCard(item) { model.openDetails(item.id) }
                    }
                }
            }
        }
    }
}

/**
 * A pending AI proposal to remove an old device record: the device, when it was last seen and
 * the AI's reason. "Onayla ve kaldır" (admins only, after a confirmation) and "Reddet".
 */
@Composable
private fun DeviceRemovalCard(
    item: DeviceRemoval,
    canApprove: Boolean,
    busy: String?,
    onApprove: (DeviceRemoval) -> Unit,
    onReject: (String?) -> Unit,
) {
    var confirmApprove by remember { mutableStateOf(false) }
    var confirmReject by remember { mutableStateOf(false) }
    var reason by remember { mutableStateOf("") }
    val name = item.title ?: stringResource(R.string.unknown_device)
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Card(
        Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.large,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
        border = BorderStroke(1.dp, OperationOrange),
    ) {
        Column(Modifier.padding(RemediationsGap), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(name, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(
                listOfNotNull(
                    item.hostname?.takeIf { it != item.title },
                    item.platform,
                    when {
                        item.online -> stringResource(R.string.removals_online_now)
                        item.lastSeenAt != null -> stringResource(R.string.removals_last_seen, remediationTime(item.lastSeenAt))
                        else -> stringResource(R.string.removals_never_seen)
                    },
                ).joinToString(" · "),
                style = MaterialTheme.typography.bodyMedium, color = if (item.online) Brand.Warning else muted,
            )
            if (item.reason.isNotEmpty()) Text(stringResource(R.string.removals_reason, item.reason), style = MaterialTheme.typography.bodyMedium)
            Text(
                listOfNotNull(
                    item.createdBy.takeIf { it.isNotEmpty() }?.let { stringResource(R.string.remediations_proposed_by, it) },
                    remediationTime(item.createdAt),
                    stringResource(R.string.remediations_approve_by, remediationTime(item.expiresAt)),
                ).joinToString(" · "),
                style = MaterialTheme.typography.labelMedium, color = muted, maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
            val working = busy == item.id
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                if (canApprove) {
                    Button(onClick = { confirmApprove = true }, enabled = busy == null) { Text(stringResource(R.string.removals_approve)) }
                }
                OutlinedButton(onClick = { reason = ""; confirmReject = true }, enabled = busy == null) { Text(stringResource(R.string.removals_reject)) }
                if (working) CircularProgressIndicator(Modifier.padding(start = 4.dp), strokeWidth = 2.dp)
            }
            if (!canApprove) Text(stringResource(R.string.removals_admin_only), style = MaterialTheme.typography.labelMedium, color = muted)
        }
    }
    if (confirmApprove) {
        AlertDialog(
            onDismissRequest = { confirmApprove = false },
            title = { Text(stringResource(R.string.removals_confirm_title, name)) },
            text = { Text(stringResource(R.string.removals_confirm_body)) },
            confirmButton = {
                TextButton(onClick = { confirmApprove = false; onApprove(item) }) {
                    Text(stringResource(R.string.removals_approve), color = Brand.Danger)
                }
            },
            dismissButton = { TextButton(onClick = { confirmApprove = false }) { Text(stringResource(R.string.cancel)) } },
        )
    }
    if (confirmReject) {
        AlertDialog(
            onDismissRequest = { confirmReject = false },
            title = { Text(stringResource(R.string.removals_confirm_reject_title, name)) },
            text = {
                OutlinedTextField(
                    reason, { reason = it.take(REMEDIATION_REASON_MAX) },
                    label = { Text(stringResource(R.string.remediations_reason_optional)) },
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                TextButton(onClick = { confirmReject = false; onReject(reason.ifBlank { null }) }) { Text(stringResource(R.string.removals_reject)) }
            },
            dismissButton = { TextButton(onClick = { confirmReject = false }) { Text(stringResource(R.string.cancel)) } },
        )
    }
}

@Composable
private fun targetText(item: Remediation): String =
    (item.deviceName ?: stringResource(R.string.unknown_device)) + if (item.isSsh) " · SSH" else ""

@Composable
private fun RemediationCard(item: Remediation, onOpen: () -> Unit) {
    val waiting = item.state == RemediationState.PROPOSED
    Card(
        Modifier.fillMaxWidth().clickable(onClick = onOpen),
        shape = MaterialTheme.shapes.large,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
        border = BorderStroke(1.dp, if (waiting) OperationOrange else MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(RemediationsGap), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    item.title, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f), maxLines = 2, overflow = TextOverflow.Ellipsis,
                )
                StateBadge(item.state)
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(targetText(item), style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f, fill = false), maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (item.risk.isNotEmpty()) Pill(remediationRiskText(item.risk), riskColor(item.risk))
            }
            Text(
                listOfNotNull(
                    item.createdBy.takeIf { it.isNotEmpty() }?.let { stringResource(R.string.remediations_proposed_by, it) },
                    remediationTime(item.createdAt),
                    if (waiting) stringResource(R.string.remediations_approve_by, remediationTime(item.expiresAt)) else null,
                ).joinToString(" · "),
                style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun RemediationDetailsScreen(
    state: RemediationsState,
    modifier: Modifier,
    model: RemediationsModel,
    onApprove: (Remediation) -> Unit,
    onAlert: (String) -> Unit,
) {
    val item = state.details
    if (item == null) {
        Box(modifier.fillMaxSize().padding(RemediationsGap), contentAlignment = Alignment.Center) {
            val error = state.detailsError
            if (error != null) Text(error, color = MaterialTheme.colorScheme.error) else CircularProgressIndicator()
        }
        return
    }
    // The dialogs keep the details they were opened on: Onayla sends exactly that stepsHash.
    var confirmApprove by remember { mutableStateOf<Remediation?>(null) }
    var confirmReject by remember { mutableStateOf<Remediation?>(null) }
    var confirmCancel by remember { mutableStateOf<Remediation?>(null) }
    val now = System.currentTimeMillis()
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Column(
        modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(RemediationsGap),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        state.detailsError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
        Text(item.title, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            StateBadge(item.state)
            if (item.risk.isNotEmpty()) Pill(remediationRiskText(item.risk), riskColor(item.risk))
        }
        remediationWarning(item)?.let {
            Surface(color = operationToneColor(item.tone).copy(alpha = 0.14f), shape = MaterialTheme.shapes.small, modifier = Modifier.fillMaxWidth()) {
                Text(it, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(12.dp))
            }
        }
        state.actionError?.let {
            Surface(color = Brand.Danger.copy(alpha = 0.14f), shape = MaterialTheme.shapes.small, modifier = Modifier.fillMaxWidth()) {
                Text(it, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(12.dp))
            }
        }
        if (item.state == RemediationState.PROPOSED && item.isDetail) {
            // An operator: no Onayla (the server would answer 403); Reddet stays.
            Text(
                stringResource(if (item.viewerCanApprove) R.string.remediations_pending_hint else R.string.remediations_admin_only),
                style = MaterialTheme.typography.bodySmall, color = muted,
            )
        }
        val canApprove = canApproveRemediation(item, now)
        val canReject = canRejectRemediation(item, now)
        val canCancel = canCancelRemediation(item)
        if (canApprove || canReject || canCancel) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (canApprove) Button(onClick = { confirmApprove = item }, enabled = !state.busy) { Text(stringResource(R.string.approve)) }
                if (canReject) OutlinedButton(onClick = { confirmReject = item }, enabled = !state.busy) { Text(stringResource(R.string.deny)) }
                if (canCancel) OutlinedButton(onClick = { confirmCancel = item }, enabled = !state.busy) { Text(stringResource(R.string.remediations_cancel_run)) }
            }
        }
        if (state.busy) CircularProgressIndicator()

        Field(stringResource(R.string.operations_field_device), listOfNotNull(targetText(item), item.deviceId).joinToString(" · "))
        item.alertId?.let { alertId ->
            Column {
                Text(stringResource(R.string.remediations_field_alert), style = MaterialTheme.typography.labelMedium, color = muted)
                TextButton(onClick = { onAlert(alertId) }, contentPadding = PaddingValues(0.dp)) { Text(stringResource(R.string.remediations_open_alert)) }
            }
        }
        if (item.createdBy.isNotEmpty()) Field(stringResource(R.string.remediations_field_proposed_by), item.createdBy)
        Field(stringResource(R.string.operations_field_created), remediationTime(item.createdAt))
        if (item.state == RemediationState.PROPOSED || item.state == RemediationState.EXPIRED) {
            Field(stringResource(R.string.remediations_field_expires), remediationTime(item.expiresAt))
        }
        item.decidedBy?.let { who ->
            Field(stringResource(R.string.remediations_field_decided_by), if (item.decidedAt != null) "$who · ${remediationTime(item.decidedAt)}" else who)
        }
        item.decisionReason?.let { Field(stringResource(R.string.remediations_field_reason), it) }
        if (item.startedAt != null) Field(stringResource(R.string.remediations_field_started), remediationTime(item.startedAt))
        if (item.finishedAt != null) Field(stringResource(R.string.operations_field_finished), remediationTime(item.finishedAt))
        item.error?.let { Field(stringResource(R.string.operations_field_error), it, mono = true, color = MaterialTheme.colorScheme.error) }
        item.message?.let { Field(stringResource(R.string.operations_field_message), it) }

        if (item.isDetail) {
            Section(stringResource(R.string.remediations_diagnosis))
            Text(item.diagnosis, style = MaterialTheme.typography.bodyMedium)
            Section(stringResource(R.string.remediations_steps, item.steps.size))
            item.steps.forEachIndexed { index, step -> StepCard(step, index) }
            Section(stringResource(R.string.remediations_verify, item.verify.size))
            if (item.verify.isEmpty()) {
                Text(stringResource(R.string.remediations_verify_none), style = MaterialTheme.typography.bodySmall, color = muted)
            } else {
                item.waitSeconds?.let {
                    Text(stringResource(R.string.remediations_verify_wait, it), style = MaterialTheme.typography.bodySmall, color = muted)
                }
            }
            item.verify.forEach { check -> CheckRow(check) }
            Field(stringResource(R.string.remediations_field_id), item.id, mono = true)
        }
    }

    confirmApprove?.let { seen ->
        AlertDialog(
            onDismissRequest = { confirmApprove = null },
            title = { Text(stringResource(R.string.remediations_confirm_approve_title)) },
            text = {
                Column(Modifier.heightIn(max = 420.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(seen.title, fontWeight = FontWeight.SemiBold)
                    Text("${targetText(seen)} · ${remediationRiskText(seen.risk)}", style = MaterialTheme.typography.bodySmall, color = muted)
                    Text(pluralStringResource(R.plurals.remediations_confirm_steps, seen.steps.size, seen.steps.size))
                    seen.steps.forEachIndexed { index, step ->
                        Text(
                            "${index + 1}. ${remediationToolText(step.tool)}" +
                                (if (step.args.isNotEmpty()) " — " + remediationArgsText(step.args) else "") +
                                (if (step.risk.isNotEmpty()) " (${remediationRiskText(step.risk)})" else ""),
                            fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall,
                        )
                    }
                    if (seen.verify.isNotEmpty()) Text(pluralStringResource(R.plurals.remediations_confirm_verify, seen.verify.size, seen.verify.size))
                    Text(stringResource(R.string.remediations_confirm_no_retry), style = MaterialTheme.typography.bodySmall, color = muted)
                }
            },
            confirmButton = {
                TextButton(onClick = { confirmApprove = null; onApprove(seen) }) { Text(stringResource(R.string.approve)) }
            },
            dismissButton = { TextButton(onClick = { confirmApprove = null }) { Text(stringResource(R.string.cancel)) } },
        )
    }
    confirmReject?.let { seen ->
        var reason by remember(seen.id) { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { confirmReject = null },
            title = { Text(stringResource(R.string.remediations_confirm_reject_title, seen.title)) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(stringResource(R.string.remediations_confirm_reject_body))
                    OutlinedTextField(
                        value = reason, onValueChange = { reason = it.take(REMEDIATION_REASON_MAX) },
                        label = { Text(stringResource(R.string.remediations_reason_optional)) },
                        modifier = Modifier.fillMaxWidth(), minLines = 2,
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = { confirmReject = null; model.reject(seen.id, reason) }) { Text(stringResource(R.string.deny)) }
            },
            dismissButton = { TextButton(onClick = { confirmReject = null }) { Text(stringResource(R.string.cancel)) } },
        )
    }
    confirmCancel?.let { seen ->
        AlertDialog(
            onDismissRequest = { confirmCancel = null },
            title = { Text(stringResource(R.string.remediations_confirm_cancel_title)) },
            text = { Text(stringResource(R.string.remediations_confirm_cancel_body)) },
            confirmButton = {
                TextButton(onClick = { confirmCancel = null; model.cancel(seen.id) }) { Text(stringResource(R.string.remediations_cancel_run)) }
            },
            dismissButton = { TextButton(onClick = { confirmCancel = null }) { Text(stringResource(R.string.cancel)) } },
        )
    }
}

@Composable
private fun Section(text: String) {
    Text(text, style = MaterialTheme.typography.titleSmall, modifier = Modifier.padding(top = 6.dp))
}

@Composable
private fun StepCard(step: RemediationStep, index: Int) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Card(
        Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.medium,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
        border = BorderStroke(if (step.uncertain) 2.dp else 1.dp, if (step.uncertain) OperationOrange else MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("${index + 1}. ${remediationToolText(step.tool)}", fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                step.result?.let { Pill(remediationStepStateText(it.state), operationToneColor(remediationStepTone(it.state))) }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(step.tool, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelSmall, color = muted)
                if (step.risk.isNotEmpty()) Pill(remediationRiskText(step.risk), riskColor(step.risk))
            }
            step.args.forEach { (key, value) ->
                Text("$key: $value", fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
            }
            if (step.why.isNotEmpty()) Text(stringResource(R.string.remediations_why, step.why), style = MaterialTheme.typography.bodySmall, color = muted)
            step.result?.let { result ->
                operationWarning(result.state)?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = OperationOrange) }
                result.error?.let { Text(it, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error) }
                result.operationId?.let { Text(stringResource(R.string.remediations_operation_id, it), style = MaterialTheme.typography.labelSmall, color = muted) }
            }
        }
    }
}

@Composable
private fun CheckRow(check: RemediationCheck) {
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(
            remediationCheckText(check.kind) +
                (if (check.args.isNotEmpty()) " — " + remediationArgsText(check.args) else "") +
                (if (check.expect.isNotEmpty()) " · " + stringResource(R.string.remediations_expect, check.expect) else ""),
            style = MaterialTheme.typography.bodyMedium,
        )
        check.result?.let { r ->
            Text(
                (if (r.ok) "✓ " + stringResource(R.string.remediations_check_passed) else "✗ " + stringResource(R.string.remediations_check_failed)) +
                    (if (r.observed.isNotEmpty()) " · ${r.observed}" else ""),
                style = MaterialTheme.typography.bodySmall,
                color = if (r.ok) Brand.Success else Brand.Danger,
            )
        }
    }
}

@Composable
private fun Field(label: String, value: String, mono: Boolean = false, color: Color = Color.Unspecified) {
    Column {
        Text(label, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(value, style = MaterialTheme.typography.bodyMedium, color = color, fontFamily = if (mono) FontFamily.Monospace else null)
    }
}

/** P6b: the red "İşlem günlüğü bozuk" line of a device card, with "Günlüğü sıfırla". */
@Composable
fun JournalWarning(onReset: (() -> Unit)?) {
    Surface(color = Brand.Danger.copy(alpha = 0.12f), shape = MaterialTheme.shapes.small, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(stringResource(R.string.journal_corrupt), color = Brand.Danger, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.bodyMedium)
            Text(stringResource(R.string.journal_corrupt_help), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (onReset != null) OutlinedButton(onClick = onReset) { Text(stringResource(R.string.journal_reset)) }
        }
    }
}

/** The confirmation of "Günlüğü sıfırla": what happens to the old journal. */
@Composable
fun JournalResetDialog(deviceName: String, onDismiss: () -> Unit, onConfirm: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.journal_reset_title, deviceName)) },
        text = { Text(stringResource(R.string.journal_reset_body)) },
        confirmButton = { TextButton(onClick = { onDismiss(); onConfirm() }) { Text(stringResource(R.string.journal_reset)) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.cancel)) } },
    )
}
