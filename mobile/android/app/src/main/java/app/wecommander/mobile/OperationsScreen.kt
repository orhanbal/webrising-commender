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
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Badge
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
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

private val OperationsGap = 16.dp

/** In progress: the app's accent blue; may-have-run: orange (not the amber of warnings). */
val OperationOrange = Color(0xFFFB923C)

@Composable
fun operationToneColor(tone: OperationTone): Color = when (tone) {
    OperationTone.Success -> Brand.Success
    OperationTone.Failed -> Brand.Danger
    OperationTone.Attention -> OperationOrange
    OperationTone.NotRun -> MaterialTheme.colorScheme.outline
    OperationTone.InProgress -> Brand.Accent
}

@Composable
fun operationStateText(state: String): String = when (state) {
    OperationState.APPROVED -> stringResource(R.string.operations_state_approved)
    OperationState.DISPATCHED -> stringResource(R.string.operations_state_dispatched)
    OperationState.ACCEPTED -> stringResource(R.string.operations_state_accepted)
    OperationState.RUNNING -> stringResource(R.string.operations_state_running)
    OperationState.SUCCEEDED -> stringResource(R.string.operations_state_succeeded)
    OperationState.FAILED -> stringResource(R.string.operations_state_failed)
    OperationState.INTERRUPTED -> stringResource(R.string.operations_state_interrupted)
    OperationState.UNKNOWN -> stringResource(R.string.operations_state_unknown)
    OperationState.NOT_EXECUTED_PROVEN -> stringResource(R.string.operations_state_not_executed)
    OperationState.DENIED -> stringResource(R.string.operations_state_denied)
    else -> state
}

/** The warning under UNKNOWN, INTERRUPTED and NOT_EXECUTED_PROVEN; null for the others. */
@Composable
fun operationWarning(state: String): String? = when (state) {
    OperationState.UNKNOWN -> stringResource(R.string.operations_warning_unknown)
    OperationState.INTERRUPTED -> stringResource(R.string.operations_warning_interrupted)
    OperationState.NOT_EXECUTED_PROVEN -> stringResource(R.string.operations_warning_not_executed)
    else -> null
}

private fun operationTime(ms: Long?): String {
    if (ms == null || ms <= 0) return "–"
    val zone = ZoneId.systemDefault()
    val time = Instant.ofEpochMilli(ms).atZone(zone)
    return if (time.toLocalDate() == LocalDate.now(zone)) DateTimeFormatter.ofLocalizedTime(FormatStyle.MEDIUM).format(time)
    else DateTimeFormatter.ofLocalizedDateTime(FormatStyle.SHORT).format(time)
}

@Composable
private fun StateBadge(state: String) {
    val color = operationToneColor(operationTone(state))
    Text(
        operationStateText(state), style = MaterialTheme.typography.labelMedium, color = color,
        modifier = Modifier
            .background(color.copy(alpha = 0.16f), RoundedCornerShape(4.dp))
            .padding(horizontal = 8.dp, vertical = 2.dp),
    )
}

/** The entry on the Onaylar screen: opens İşlemler, with the count of operations that need attention. */
@Composable
fun OperationsEntry(attention: Int, onOpen: () -> Unit) {
    Card(
        Modifier.fillMaxWidth().clickable(onClick = onOpen),
        shape = MaterialTheme.shapes.large,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
        border = BorderStroke(1.dp, if (attention > 0) OperationOrange else MaterialTheme.colorScheme.outlineVariant),
    ) {
        Row(Modifier.padding(OperationsGap), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(stringResource(R.string.operations_title), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                Text(
                    if (attention > 0) stringResource(R.string.operations_attention_count, attention) else stringResource(R.string.operations_entry_hint),
                    style = MaterialTheme.typography.bodySmall,
                    color = if (attention > 0) OperationOrange else MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            if (attention > 0) Badge(containerColor = OperationOrange, contentColor = Color.Black) { Text(attention.toString()) }
        }
    }
}

/**
 * İşlemler (V2 B03): the approved high-risk operations, newest first, with a state badge and the
 * filters; a tap opens the details. Read-only: there is no button that runs an operation again
 * (a retry of an UNKNOWN or INTERRUPTED one needs a new approval). Yenile is the top bar's refresh.
 */
@Composable
fun OperationsScreen(state: OperationsState, modifier: Modifier, model: OperationsModel) {
    val details = state.detailsId
    if (details != null) {
        OperationDetailsScreen(state, modifier)
        return
    }
    Column(modifier.fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = OperationsGap, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            OperationFilter.entries.forEach { filter ->
                FilterChip(
                    selected = state.filter == filter,
                    onClick = { model.setFilter(filter) },
                    label = {
                        Text(
                            stringResource(
                                when (filter) {
                                    OperationFilter.All -> R.string.operations_filter_all
                                    OperationFilter.Attention -> R.string.operations_filter_attention
                                    OperationFilter.Running -> R.string.operations_filter_running
                                    OperationFilter.Finished -> R.string.operations_filter_finished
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
                    contentPadding = PaddingValues(OperationsGap),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    state.error?.let { error ->
                        item { Text(error, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium) }
                    }
                    if (state.loaded && shown.isEmpty()) {
                        item {
                            Text(
                                stringResource(if (state.items.isEmpty()) R.string.operations_empty else R.string.operations_empty_filter),
                                color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodyLarge,
                                modifier = Modifier.fillMaxWidth().padding(vertical = 32.dp),
                            )
                        }
                    }
                    items(shown, key = { it.id }) { operation ->
                        OperationCard(operation) { model.openDetails(operation.id) }
                    }
                }
            }
        }
    }
}

@Composable
private fun OperationCard(operation: Operation, onOpen: () -> Unit) {
    val context = LocalContext.current
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Card(
        Modifier.fillMaxWidth().clickable(onClick = onOpen),
        shape = MaterialTheme.shapes.large,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
        border = BorderStroke(1.dp, if (operation.needsAttention) OperationOrange else MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(OperationsGap), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    operation.deviceName ?: stringResource(R.string.unknown_device),
                    style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
                if (operation.isSsh) {
                    Text(
                        stringResource(R.string.monitor_ssh_badge), style = MaterialTheme.typography.labelSmall, color = Brand.Accent,
                        modifier = Modifier.padding(end = 8.dp),
                    )
                }
                StateBadge(operation.state)
            }
            Text(kindLabel(context, operation.actionKind), style = MaterialTheme.typography.bodyMedium)
            if (operation.summary.isNotEmpty()) {
                Text(
                    operation.summary, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall,
                    maxLines = 3, overflow = TextOverflow.Ellipsis,
                )
            }
            operationWarning(operation.state)?.let {
                Text(it, style = MaterialTheme.typography.bodySmall, color = operationToneColor(operation.tone))
            }
            Text(
                listOfNotNull(
                    operation.requestedBy.takeIf { it.isNotEmpty() }?.let { stringResource(R.string.operations_requested_by, it) },
                    operationTime(operation.createdAt),
                ).joinToString(" · "),
                style = MaterialTheme.typography.labelMedium, color = muted, maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun OperationDetailsScreen(state: OperationsState, modifier: Modifier) {
    val context = LocalContext.current
    val operation = state.details
    if (operation == null) {
        Box(modifier.fillMaxSize().padding(OperationsGap), contentAlignment = Alignment.Center) {
            val error = state.detailsError
            if (error != null) Text(error, color = MaterialTheme.colorScheme.error) else CircularProgressIndicator()
        }
        return
    }
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Column(
        modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(OperationsGap),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        state.detailsError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                operation.deviceName ?: stringResource(R.string.unknown_device),
                style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f),
            )
            Spacer(Modifier.width(8.dp))
            StateBadge(operation.state)
        }
        operationWarning(operation.state)?.let {
            Surface(color = operationToneColor(operation.tone).copy(alpha = 0.14f), shape = MaterialTheme.shapes.small, modifier = Modifier.fillMaxWidth()) {
                Text(it, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(12.dp))
            }
        }
        Field(stringResource(R.string.operations_field_action), kindLabel(context, operation.actionKind) +
            (if (operation.actionKind.isNotEmpty()) " (${operation.actionKind})" else ""))
        if (operation.summary.isNotEmpty()) Field(stringResource(R.string.operations_field_summary), operation.summary, mono = true)
        Field(stringResource(R.string.operations_field_state), operationStateText(operation.state))
        Field(stringResource(R.string.operations_field_device), listOfNotNull(operation.deviceName, operation.deviceId).joinToString(" · ").ifEmpty { "–" })
        if (operation.requestedBy.isNotEmpty()) Field(stringResource(R.string.operations_field_requested_by), operation.requestedBy)
        Field(stringResource(R.string.operations_field_created), operationTime(operation.createdAt))
        Field(stringResource(R.string.operations_field_updated), operationTime(operation.updatedAt))
        if (operation.finishedAt != null) Field(stringResource(R.string.operations_field_finished), operationTime(operation.finishedAt))
        operation.error?.let { Field(stringResource(R.string.operations_field_error), it, mono = true, color = MaterialTheme.colorScheme.error) }
        operation.message?.let { Field(stringResource(R.string.operations_field_message), it) }
        Field(stringResource(R.string.operations_field_id), operation.id, mono = true)
        Text(stringResource(R.string.operations_field_result), style = MaterialTheme.typography.titleSmall, modifier = Modifier.padding(top = 6.dp))
        val result = operation.result
        if (result == null) {
            Text(stringResource(R.string.operations_no_result), style = MaterialTheme.typography.bodySmall, color = muted)
        } else {
            Surface(color = MaterialTheme.colorScheme.background, shape = MaterialTheme.shapes.small, modifier = Modifier.fillMaxWidth()) {
                Text(
                    result, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.horizontalScroll(rememberScrollState()).padding(12.dp),
                )
            }
        }
    }
}

@Composable
private fun Field(label: String, value: String, mono: Boolean = false, color: Color = Color.Unspecified) {
    Column {
        Text(label, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(
            value, style = MaterialTheme.typography.bodyMedium, color = color,
            fontFamily = if (mono) FontFamily.Monospace else null,
        )
    }
}
