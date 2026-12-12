package app.wecommander.mobile

import android.content.ClipData
import android.content.ClipboardManager
import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

private val DetailsGap = 16.dp

/** "14:30:05" today, with the date otherwise; "–" when missing. */
private fun detailsTime(ms: Long?): String {
    if (ms == null || ms <= 0) return "–"
    val zone = ZoneId.systemDefault()
    val time = Instant.ofEpochMilli(ms).atZone(zone)
    return if (time.toLocalDate() == LocalDate.now(zone)) DateTimeFormatter.ofLocalizedTime(FormatStyle.MEDIUM).format(time)
    else DateTimeFormatter.ofLocalizedDateTime(FormatStyle.SHORT).format(time)
}

@Composable
private fun incidentKindText(kind: String): String = when (kind) {
    "alert_opened" -> stringResource(R.string.alert_details_kind_opened)
    "alert_resolved" -> stringResource(R.string.alert_details_kind_resolved)
    "alert_acknowledged" -> stringResource(R.string.alert_details_kind_acknowledged)
    "power" -> stringResource(R.string.alert_details_kind_power)
    "control" -> stringResource(R.string.alert_details_kind_control)
    "offline" -> stringResource(R.string.alert_details_kind_offline)
    "online" -> stringResource(R.string.alert_details_kind_online)
    else -> kind
}

/**
 * Alarm "Ayrıntılar": read-only. The alert, the newest samples, the timeline, failed services,
 * unhealthy containers and the machine's error/warning log lines (marked as text programs on the
 * machine wrote), with Kopyala (the whole JSON, for an AI chat). Yenile is the top bar's refresh.
 */
@Composable
fun AlertDetailsScreen(item: AlertItem, state: AlertsState, modifier: Modifier, onHistory: (PermissionRef) -> Unit = {}) {
    val context = LocalContext.current
    val texts = remember(context) { alertTexts(context) }
    val copied = stringResource(R.string.alert_details_copied)
    val details = state.details
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    if (details == null) {
        Box(modifier.fillMaxSize().padding(DetailsGap), contentAlignment = Alignment.Center) {
            val error = state.detailsError
            if (error != null) Text(error, color = MaterialTheme.colorScheme.error) else CircularProgressIndicator()
        }
        return
    }
    val alert = details.alert ?: item
    val color = when {
        !alert.isOpen -> Brand.Success
        alert.isCritical -> Brand.Danger
        else -> Brand.Warning
    }
    Column(
        modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(DetailsGap),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        state.detailsError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
        if (details.partial) Text(stringResource(R.string.alert_details_partial), color = Brand.Warning, style = MaterialTheme.typography.bodySmall)
        if (details.truncated) Text(stringResource(R.string.alert_details_truncated), color = muted, style = MaterialTheme.typography.bodySmall)

        // Header.
        DetailsCard {
            Text(
                details.target?.name?.ifEmpty { null } ?: alert.targetName.ifEmpty { stringResource(R.string.unknown_device) },
                style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold,
            )
            Text(alertRuleText(alert, texts), style = MaterialTheme.typography.bodyLarge)
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                Tag(stringResource(if (alert.isCritical) R.string.alert_severity_critical else R.string.alert_severity_warning), warn = alert.isCritical && alert.isOpen)
                Tag(
                    when (alert.state) {
                        "acknowledged" -> stringResource(R.string.alert_state_acknowledged)
                        "resolved" -> stringResource(R.string.alert_state_resolved)
                        else -> stringResource(R.string.alert_state_open)
                    },
                )
            }
            Text(
                stringResource(R.string.alert_details_opened, detailsTime(alert.openedAt)) +
                    (alert.resolvedAt?.let { " · " + stringResource(R.string.alert_details_resolved, detailsTime(it)) } ?: ""),
                style = MaterialTheme.typography.labelMedium, color = color,
            )
            details.target?.online?.let { online ->
                Text(
                    stringResource(if (online) R.string.alert_details_kind_online else R.string.alert_details_kind_offline) +
                        (details.target.platform.takeIf { it.isNotEmpty() }?.let { " · $it" } ?: ""),
                    style = MaterialTheme.typography.labelMedium, color = muted,
                )
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton(
                onClick = {
                    context.getSystemService(ClipboardManager::class.java)
                        ?.setPrimaryClip(ClipData.newPlainText("WECOMMANDER", details.json))
                    Toast.makeText(context, copied, Toast.LENGTH_SHORT).show()
                },
            ) { Text(stringResource(R.string.alert_details_copy)) }
            // Geçmiş (INF-15): the metric history of the alert's device or SSH server, when it has one.
            (alertHistoryRef(alert) ?: alertHistoryRef(item))?.let { ref ->
                OutlinedButton(onClick = { onHistory(ref) }) { Text(stringResource(R.string.history_button)) }
            }
        }
        Text(stringResource(R.string.alert_details_copy_help), style = MaterialTheme.typography.bodySmall, color = muted)

        // Samples.
        DetailsTitle(stringResource(R.string.alert_details_samples))
        val samples = latestIncidentSamples(details)
        if (samples.isEmpty()) {
            Text(stringResource(R.string.alert_details_no_samples), style = MaterialTheme.typography.bodySmall, color = muted)
        } else {
            // GPU and CPU temperature columns only when the samples have them (INF-14).
            val gpuTemp = hasGpuTemp(samples)
            val cpuTemp = hasCpuTemp(samples)
            DetailsCard {
                SampleRow(
                    stringResource(R.string.alert_details_time), stringResource(R.string.alert_details_cpu),
                    stringResource(R.string.alert_details_memory), stringResource(R.string.alert_details_disk),
                    gpuTemp = if (gpuTemp) stringResource(R.string.alert_details_gpu_temp) else null,
                    cpuTemp = if (cpuTemp) stringResource(R.string.alert_details_cpu_temp) else null,
                    header = true,
                )
                val offline = stringResource(R.string.alert_details_kind_offline)
                samples.forEach { s ->
                    SampleRow(
                        detailsTime(s.at) + if (s.online == false) " · $offline" else "",
                        incidentPercent(s.cpu), incidentPercent(s.memory), incidentPercent(s.disk),
                        gpuTemp = if (gpuTemp) incidentTemperature(s.gpuTempMax) else null,
                        cpuTemp = if (cpuTemp) incidentTemperature(s.cpuTemp) else null,
                    )
                }
            }
        }

        // Timeline.
        DetailsTitle(stringResource(R.string.alert_details_timeline))
        if (details.timeline.isEmpty()) {
            Text(stringResource(R.string.alert_details_no_events), style = MaterialTheme.typography.bodySmall, color = muted)
        } else {
            DetailsCard {
                details.timeline.forEach { e ->
                    Column {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(detailsTime(e.at), style = MaterialTheme.typography.labelMedium, color = muted)
                            Text(incidentKindText(e.kind), style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                        }
                        if (e.text.isNotEmpty()) Text(e.text, style = MaterialTheme.typography.bodySmall)
                    }
                }
            }
        }

        // Services and containers.
        EntrySection(stringResource(R.string.alert_details_services), details.failedServices, details.servicesError, stringResource(R.string.alert_details_no_services))
        EntrySection(stringResource(R.string.alert_details_containers), details.unhealthyContainers, details.containersError, stringResource(R.string.alert_details_no_containers))

        // Logs.
        DetailsTitle(stringResource(R.string.alert_details_logs))
        val source = when (details.logSource) {
            "journal" -> "journald"
            "eventlog" -> stringResource(R.string.alert_details_source_eventlog)
            "unifiedlog" -> stringResource(R.string.alert_details_source_unifiedlog)
            else -> null
        }
        Text(
            stringResource(R.string.alert_details_untrusted) + (source?.let { " ($it)" } ?: ""),
            style = MaterialTheme.typography.bodySmall, color = Brand.Warning,
        )
        val logsError = details.logsError
        when {
            logsError != null -> Text(stringResource(R.string.alert_details_section_error, logsError), style = MaterialTheme.typography.bodySmall, color = muted)
            details.logs.isEmpty() -> Text(stringResource(R.string.alert_details_no_logs), style = MaterialTheme.typography.bodySmall, color = muted)
            else -> DetailsCard {
                Column(Modifier.horizontalScroll(rememberScrollState())) {
                    details.logs.forEach { line ->
                        val prefix = listOfNotNull(line.at?.let(::detailsTime), line.unit.ifEmpty { null }).joinToString("  ")
                        Text(
                            (if (prefix.isEmpty()) "" else "$prefix  ") + line.text,
                            fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, softWrap = false,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun DetailsTitle(text: String) {
    Text(text, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 6.dp))
}

@Composable
private fun DetailsCard(content: @Composable () -> Unit) {
    Card(
        Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.large,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) { content() }
    }
}

@Composable
private fun SampleRow(
    time: String,
    cpu: String,
    memory: String,
    disk: String,
    gpuTemp: String? = null,
    cpuTemp: String? = null,
    header: Boolean = false,
) {
    val style = if (header) MaterialTheme.typography.labelMedium else MaterialTheme.typography.bodySmall
    val weight = if (header) FontWeight.SemiBold else FontWeight.Normal
    // Narrower columns when the temperature columns are there too.
    val column = if (gpuTemp != null || cpuTemp != null) 52.dp else 64.dp
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(time, style = style, fontWeight = weight, modifier = Modifier.weight(1f))
        Text(cpu, style = style, fontWeight = weight, modifier = Modifier.width(column))
        Text(memory, style = style, fontWeight = weight, modifier = Modifier.width(column))
        Text(disk, style = style, fontWeight = weight, modifier = Modifier.width(column))
        gpuTemp?.let { Text(it, style = style, fontWeight = weight, modifier = Modifier.width(column)) }
        cpuTemp?.let { Text(it, style = style, fontWeight = weight, modifier = Modifier.width(column)) }
    }
}

@Composable
private fun EntrySection(title: String, entries: List<IncidentEntry>, error: String?, empty: String) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    DetailsTitle(title)
    when {
        error != null -> Text(stringResource(R.string.alert_details_section_error, error), style = MaterialTheme.typography.bodySmall, color = muted)
        entries.isEmpty() -> Text(empty, style = MaterialTheme.typography.bodySmall, color = muted)
        else -> DetailsCard {
            entries.forEach { entry ->
                Column {
                    Text(entry.name, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodyMedium)
                    if (entry.detail.isNotEmpty()) Text(entry.detail, style = MaterialTheme.typography.bodySmall, color = muted)
                }
            }
        }
    }
}
