package app.wecommander.mobile

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

private val NetworkGap = 16.dp
private val Orange = Color(0xFFFB923C)

@Composable
private fun toneColor(tone: SecurityTone): Color = when (tone) {
    SecurityTone.Success -> Brand.Success
    SecurityTone.Warning -> Orange
    SecurityTone.Danger -> Brand.Danger
    SecurityTone.Neutral -> MaterialTheme.colorScheme.onSurfaceVariant
}

@Composable
private fun Badge(text: String, color: Color) {
    Text(
        text, style = MaterialTheme.typography.labelSmall, color = color, maxLines = 1,
        modifier = Modifier
            .background(color.copy(alpha = 0.14f), RoundedCornerShape(4.dp))
            .padding(horizontal = 6.dp, vertical = 1.dp),
    )
}

@Composable
private fun SectionCard(content: @Composable () -> Unit) {
    Card(
        Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.large,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(NetworkGap), verticalArrangement = Arrangement.spacedBy(8.dp)) { content() }
    }
}

@Composable
private fun SectionTitle(text: String) {
    Text(text, style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(top = 4.dp))
}

@Composable
private fun ErrorLine(text: String) {
    Text(text, color = Brand.Danger, style = MaterialTheme.typography.bodyMedium)
}

/**
 * Ağ ve güvenlik (read-only): the security summary, the firewall and the listening ports of one agent
 * device or shared SSH server ([ref]), read when opened and on Yenile (top bar) or a pull. Each section
 * shows its own error while the others still show. No actions.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NetworkScreen(ref: PermissionRef, network: NetworkState, modifier: Modifier, model: NetworkModel) {
    LaunchedEffect(ref) { model.open(ref) }
    val current = network.ref == ref
    PullToRefreshBox(
        isRefreshing = current && network.loading && network.loaded,
        onRefresh = { model.refresh() },
        modifier = modifier.fillMaxSize(),
    ) {
        if (!current || !network.loaded) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            return@PullToRefreshBox
        }
        val report = network.network
        val ports = report?.ports
        val shownPorts = ports?.let { visiblePorts(it.ports, network.exposedOnly) }.orEmpty()
        LazyColumn(
            Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = NetworkGap, end = NetworkGap, top = 8.dp, bottom = NetworkGap),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            item(key = "readonly") {
                Text(
                    stringResource(R.string.network_readonly_line), style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            // ---- Güvenlik özeti ----
            item(key = "security-title") { SectionTitle(stringResource(R.string.security_summary_title)) }
            item(key = "security") {
                SectionCard {
                    val security = network.security
                    when {
                        network.securityError != null -> ErrorLine(network.securityError)
                        security == null || security.checks.isEmpty() -> Text(
                            stringResource(R.string.security_no_checks), color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        else -> {
                            val critical = criticalCount(security.checks)
                            val warn = warnCount(security.checks)
                            Text(
                                if (critical == 0 && warn == 0) stringResource(R.string.security_status_ok)
                                else stringResource(R.string.security_counts, critical, warn),
                                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            orderedChecks(security.checks).forEach { check -> CheckRow(check) }
                        }
                    }
                }
            }
            // ---- Güvenlik duvarı ----
            item(key = "firewall-title") { SectionTitle(stringResource(R.string.firewall_title)) }
            item(key = "firewall") {
                SectionCard {
                    val firewall = report?.firewall
                    when {
                        network.networkError != null -> ErrorLine(network.networkError)
                        firewall == null -> ErrorLine(report?.firewallError ?: stringResource(R.string.network_part_failed))
                        else -> FirewallBody(firewall)
                    }
                }
            }
            // ---- Dinleyen portlar ----
            item(key = "ports-title") {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        SectionTitle(stringResource(R.string.ports_title))
                        if (ports != null) {
                            Text(
                                stringResource(R.string.ports_counts, ports.ports.size, ports.exposedCount),
                                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                    if (ports != null) {
                        FilterChip(
                            selected = network.exposedOnly,
                            onClick = { model.setExposedOnly(!network.exposedOnly) },
                            label = { Text(stringResource(R.string.ports_exposed_only)) },
                        )
                    }
                }
            }
            when {
                network.networkError != null -> item(key = "ports-error") { SectionCard { ErrorLine(network.networkError) } }
                ports == null -> item(key = "ports-error") {
                    SectionCard { ErrorLine(report?.portsError ?: stringResource(R.string.network_part_failed)) }
                }
                else -> {
                    if (ports.partial || ports.note != null) {
                        item(key = "ports-note") {
                            Text(
                                ports.note ?: stringResource(R.string.ports_partial_note),
                                style = MaterialTheme.typography.bodySmall, color = Orange,
                            )
                        }
                    }
                    if (shownPorts.isEmpty()) {
                        item(key = "ports-empty") {
                            Text(
                                stringResource(if (network.exposedOnly) R.string.ports_none_exposed else R.string.ports_none),
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                    items(shownPorts, key = { "${it.proto}|${it.address}|${it.port}|${it.pid}" }) { PortRow(it) }
                }
            }
        }
    }
}

@Composable
private fun CheckRow(check: SecurityCheck) {
    val color = toneColor(securityTone(check.status))
    Row(Modifier.fillMaxWidth().padding(vertical = 4.dp), verticalAlignment = Alignment.Top) {
        Box(Modifier.padding(top = 6.dp).size(10.dp).background(color, CircleShape))
        Spacer(Modifier.width(10.dp))
        Column(Modifier.weight(1f)) {
            Text(
                securityCheckTitle(check.id)?.let { stringResource(it) } ?: fallbackCheckTitle(check),
                style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.SemiBold,
            )
            if (check.detail.isNotEmpty()) {
                Text(check.detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        Spacer(Modifier.width(8.dp))
        Badge(stringResource(securityStatusLabel(check.status)), color)
    }
}

@Composable
private fun FirewallBody(f: FirewallStatus) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Badge(stringResource(firewallStateLabel(f)), toneColor(firewallTone(f)))
        when (val product = firewallProduct(f.product)) {
            is ProductName.Res -> Text(stringResource(product.id), fontWeight = FontWeight.SemiBold)
            is ProductName.Plain -> Text(product.text, fontWeight = FontWeight.SemiBold)
            null -> {}
        }
        f.rules?.let {
            Text(
                stringResource(R.string.firewall_rules, it), style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
    if (f.summary.isNotEmpty()) {
        Text(f.summary, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
    f.profiles.forEach { p ->
        val state = stringResource(if (p.enabled) R.string.firewall_profile_on else R.string.firewall_profile_off)
        val inbound = when (p.defaultInbound) {
            "block" -> stringResource(R.string.firewall_inbound_block)
            "allow" -> stringResource(R.string.firewall_inbound_allow)
            else -> null
        }
        Text(listOfNotNull("${p.name}: $state", inbound).joinToString(" · "), style = MaterialTheme.typography.bodyMedium)
    }
    f.error?.let { error ->
        val label = networkErrorLabel(networkError(0, error))
        Text(label?.let { stringResource(it) } ?: error, style = MaterialTheme.typography.bodySmall, color = Orange)
    }
}

@Composable
private fun PortRow(p: ListeningPort) {
    Card(
        Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.medium,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
    ) {
        Row(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(
                p.proto.uppercase().ifEmpty { "?" }, style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.width(40.dp),
            )
            Column(Modifier.weight(1f)) {
                Text(p.endpoint, fontFamily = FontFamily.Monospace, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    listOfNotNull(p.processText, p.user).joinToString(" · ").ifEmpty { "—" },
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
            }
            if (p.exposed) {
                Spacer(Modifier.width(8.dp))
                Badge(stringResource(R.string.ports_exposed_badge), Orange)
            }
        }
    }
}
