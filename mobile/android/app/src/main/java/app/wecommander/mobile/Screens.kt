package app.wecommander.mobile

import android.content.Intent
import android.provider.Settings
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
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
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

private val Gap = 16.dp

// ---- sign-in ----

@Composable
fun SignInScreen(state: UiState, modifier: Modifier, onSignIn: (String) -> Unit) {
    var server by rememberSaveable { mutableStateOf(state.server) }
    Column(
        modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(Gap),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(stringResource(R.string.signin_title), style = MaterialTheme.typography.headlineSmall)
        Text(stringResource(R.string.signin_help), color = MaterialTheme.colorScheme.onSurfaceVariant)
        OutlinedTextField(
            value = server, onValueChange = { server = it },
            label = { Text(stringResource(R.string.server_address)) },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
            modifier = Modifier.fillMaxWidth(),
        )
        Button(onClick = { onSignIn(server) }, enabled = !state.busy, modifier = Modifier.fillMaxWidth()) {
            Text(stringResource(R.string.signin_button))
        }
    }
}

@Composable
fun LinkingScreen(state: UiState, modifier: Modifier, onOpen: () -> Unit, onCancel: () -> Unit) {
    Column(
        modifier.fillMaxSize().padding(Gap),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(stringResource(R.string.linking_title), style = MaterialTheme.typography.headlineSmall)
        Text(stringResource(R.string.linking_help), color = MaterialTheme.colorScheme.onSurfaceVariant)
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp)
            Text(stringResource(R.string.linking_waiting))
        }
        Button(onClick = onOpen, enabled = state.approveUrl != null, modifier = Modifier.fillMaxWidth()) {
            Text(stringResource(R.string.linking_open))
        }
        TextButton(onClick = onCancel, modifier = Modifier.fillMaxWidth()) { Text(stringResource(R.string.cancel)) }
    }
}

// ---- approvals ----

/** Ticks once a second while shown, for the countdowns. */
@Composable
fun rememberNow(): Long {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(1_000)
            now = System.currentTimeMillis()
        }
    }
    return now
}

@Composable
fun remaining(expiresAt: Long, now: Long): String {
    val ms = expiresAt - now
    if (ms <= 0) return stringResource(R.string.expired)
    val m = ms / 60_000
    val s = (ms % 60_000) / 1000
    return if (m > 0) stringResource(R.string.remaining_min_sec, m, s) else stringResource(R.string.remaining_sec, s)
}

@Composable
fun ApprovalsScreen(state: UiState, modifier: Modifier, onDecide: (Approval, Boolean) -> Unit) {
    val now = rememberNow()
    if (!state.loaded) {
        Box(modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
        return
    }
    if (state.autonomy.isNotEmpty() && state.pending.isEmpty()) {
        Column(modifier.padding(Gap)) { AutonomyBanner(state) }
    }
    if (state.pending.isEmpty()) {
        Box(modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) {
            Text(
                stringResource(R.string.approvals_empty),
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodyLarge,
            )
        }
        return
    }
    val names = state.devices.associate { it.id to it.name }
    LazyColumn(modifier.fillMaxSize(), contentPadding = androidx.compose.foundation.layout.PaddingValues(Gap), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (state.autonomy.isNotEmpty()) item { AutonomyBanner(state) }
        items(state.pending, key = { it.id }) { approval ->
            ApprovalCard(approval, names[approval.deviceId], now, approval.id in state.deciding, onDecide)
        }
    }
}

@Composable
fun ApprovalCard(approval: Approval, deviceName: String?, now: Long, deciding: Boolean, onDecide: (Approval, Boolean) -> Unit) {
    val context = LocalContext.current
    val expired = approval.expiresAt <= now
    Card(
        Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.large,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
        border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(Gap), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(8.dp).background(if (expired) MaterialTheme.colorScheme.outline else Brand.Warning, CircleShape))
                Spacer(Modifier.width(10.dp))
                Text(
                    approval.targetLabel ?: deviceName ?: stringResource(R.string.unknown_device),
                    style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
                Text(remaining(approval.expiresAt, now), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Tag(kindLabel(context, approval.kind))
                if (approval.runAsRoot) Tag("root", warn = true)
            }
            if (approval.summary.isNotEmpty()) {
                Surface(color = MaterialTheme.colorScheme.background, shape = MaterialTheme.shapes.small, modifier = Modifier.fillMaxWidth()) {
                    Text(
                        approval.summary, fontFamily = FontFamily.Monospace, color = MaterialTheme.colorScheme.onPrimaryContainer,
                        style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(12.dp),
                        maxLines = 8, overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(
                    onClick = { onDecide(approval, false) }, enabled = !expired && !deciding,
                    modifier = Modifier.weight(1f).height(48.dp),
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error),
                    border = androidx.compose.foundation.BorderStroke(1.dp, MaterialTheme.colorScheme.error.copy(alpha = 0.5f)),
                ) {
                    Text(stringResource(R.string.deny))
                }
                Button(onClick = { onDecide(approval, true) }, enabled = !expired && !deciding, modifier = Modifier.weight(1f).height(48.dp)) {
                    Text(stringResource(R.string.approve))
                }
            }
            Text(stringResource(R.string.approve_once_help), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
fun Tag(text: String, warn: Boolean = false) {
    Surface(
        color = if (warn) MaterialTheme.colorScheme.errorContainer else MaterialTheme.colorScheme.secondaryContainer,
        shape = MaterialTheme.shapes.extraSmall,
    ) {
        Text(text, style = MaterialTheme.typography.labelMedium, modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp))
    }
}

@Composable
fun AutonomyBanner(state: UiState) {
    Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.tertiaryContainer), modifier = Modifier.fillMaxWidth()) {
        Text(
            stringResource(R.string.autonomy_banner, state.autonomy.size),
            modifier = Modifier.padding(Gap), style = MaterialTheme.typography.bodyMedium,
        )
    }
}

fun until(iso: String?, forever: String): String {
    if (iso == null) return forever
    return runCatching {
        ZonedDateTime.ofInstant(Instant.parse(iso), ZoneId.systemDefault())
            .format(DateTimeFormatter.ofLocalizedDateTime(FormatStyle.SHORT))
    }.getOrDefault(iso)
}

// ---- autonomous mode ----

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun AutonomyScreen(
    state: UiState,
    modifier: Modifier,
    onStart: (Int?, List<String>?, String, (Boolean) -> Unit) -> Unit,
    onStop: () -> Unit,
) {
    var some by rememberSaveable { mutableStateOf(false) }
    var selected by rememberSaveable { mutableStateOf(setOf<String>()) }
    var choice by rememberSaveable { mutableStateOf("60") }
    var password by rememberSaveable { mutableStateOf("") }
    var confirmStop by remember { mutableStateOf(false) }
    val forever = stringResource(R.string.forever)
    Column(modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(Gap), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (state.autonomy.isNotEmpty()) {
            Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.tertiaryContainer), modifier = Modifier.fillMaxWidth()) {
                Column(Modifier.padding(Gap), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(stringResource(R.string.autonomy_on), style = MaterialTheme.typography.titleMedium)
                    state.autonomy.forEach { Text("${it.name} · ${until(it.trustFullUntil, forever)}") }
                    Button(
                        onClick = { confirmStop = true }, enabled = !state.busy,
                        colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error),
                    ) { Text(stringResource(R.string.autonomy_stop_all)) }
                }
            }
        }
        Text(stringResource(R.string.autonomy_title), style = MaterialTheme.typography.titleMedium)
        Text(stringResource(R.string.autonomy_help), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(stringResource(R.string.scope), style = MaterialTheme.typography.labelLarge)
        Row(verticalAlignment = Alignment.CenterVertically) {
            RadioButton(selected = !some, onClick = { some = false }); Text(stringResource(R.string.scope_all))
            Spacer(Modifier.size(12.dp))
            RadioButton(selected = some, onClick = { some = true }); Text(stringResource(R.string.scope_some))
        }
        if (some) {
            state.devices.forEach { device ->
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(
                        checked = device.id in selected,
                        onCheckedChange = { selected = if (it) selected + device.id else selected - device.id },
                    )
                    Text(device.name)
                }
            }
        }
        Text(stringResource(R.string.duration), style = MaterialTheme.typography.labelLarge)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf(
                "30" to stringResource(R.string.duration_30m),
                "60" to stringResource(R.string.duration_1h),
                "240" to stringResource(R.string.duration_4h),
                "morning" to stringResource(R.string.duration_morning),
                "" to forever,
            ).forEach { (value, label) ->
                FilterChip(selected = choice == value, onClick = { choice = value }, label = { Text(label) })
            }
        }
        OutlinedTextField(
            value = password, onValueChange = { password = it },
            label = { Text(stringResource(R.string.account_password)) },
            singleLine = true, visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
            modifier = Modifier.fillMaxWidth(),
        )
        val devices = if (some) selected.toList() else null
        Button(
            onClick = {
                onStart(minutesFor(choice), devices, password) { ok -> if (ok) password = "" }
            },
            enabled = !state.busy && password.isNotEmpty() && (devices == null || devices.isNotEmpty()),
            modifier = Modifier.fillMaxWidth(),
        ) { Text(stringResource(R.string.autonomy_start)) }
    }
    if (confirmStop) {
        AlertDialog(
            onDismissRequest = { confirmStop = false },
            title = { Text(stringResource(R.string.autonomy_stop_all)) },
            text = { Text(stringResource(R.string.autonomy_stop_help)) },
            confirmButton = { TextButton(onClick = { confirmStop = false; onStop() }) { Text(stringResource(R.string.autonomy_stop_all)) } },
            dismissButton = { TextButton(onClick = { confirmStop = false }) { Text(stringResource(R.string.cancel)) } },
        )
    }
}

/** Minutes for a duration chip; "morning" is until 09:00 tomorrow (or today, if before 9). */
fun minutesFor(choice: String, now: ZonedDateTime = ZonedDateTime.now()): Int? = when (choice) {
    "" -> null
    "morning" -> {
        var target = now.withHour(9).withMinute(0).withSecond(0).withNano(0)
        if (!target.isAfter(now)) target = target.plusDays(1)
        maxOf(5, java.time.Duration.between(now, target).toMinutes().toInt())
    }
    else -> choice.toIntOrNull()
}

// ---- devices ----

@Composable
fun DevicesScreen(
    state: UiState,
    modifier: Modifier,
    model: AppModel,
    onRefresh: () -> Unit,
    onProcesses: (String) -> Unit = {},
    onTasks: () -> Unit = {},
    onTerminal: (String) -> Unit = {},
    onFiles: (String) -> Unit = {},
) {
    val forever = stringResource(R.string.forever)
    var refreshing by remember { mutableStateOf(false) }
    var editing by remember { mutableStateOf<Device?>(null) }
    var confirmUpdate by remember { mutableStateOf<Device?>(null) }
    val canUpdate = canUpdateRole(state.me?.role)
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { model.runUpdateWatch() }
    }
    confirmUpdate?.let { device ->
        AlertDialog(
            onDismissRequest = { confirmUpdate = null },
            title = { Text(stringResource(R.string.update_confirm_title, device.name)) },
            text = { Text(stringResource(R.string.update_confirm_body)) },
            confirmButton = {
                TextButton(onClick = { confirmUpdate = null; model.updateDevice(device) }) { Text(stringResource(R.string.update_button)) }
            },
            dismissButton = { TextButton(onClick = { confirmUpdate = null }) { Text(stringResource(R.string.cancel)) } },
        )
    }
    editing?.let { device ->
        PermissionsDialog(device, busy = state.busy, onDismiss = { editing = null }) { level, minutes, root, net, password ->
            model.setDevicePermissions(device, level, minutes, root, net, password) { ok -> if (ok) editing = null }
        }
    }
    PullToRefreshBox(isRefreshing = refreshing, onRefresh = { refreshing = true; onRefresh() }, modifier = modifier.fillMaxSize()) {
        LaunchedEffect(state.devices) { refreshing = false }
        if (state.devices.isEmpty()) {
            Box(Modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) {
                Text(stringResource(R.string.devices_empty), color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        } else {
            LazyColumn(Modifier.fillMaxSize()) {
                item(key = "scheduled-tasks") {
                    Row(
                        Modifier.fillMaxWidth().clickable(onClick = onTasks).padding(horizontal = Gap, vertical = 14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(stringResource(R.string.tasks_title), style = MaterialTheme.typography.titleSmall, color = Brand.Accent)
                            Text(
                                stringResource(R.string.tasks_entry_help), style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        Text("›", style = MaterialTheme.typography.titleLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    HorizontalDivider()
                }
                items(state.devices, key = { it.id }) { device ->
                    Row(
                        Modifier.fillMaxWidth().clickable { editing = device }.padding(horizontal = Gap, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Box(
                            Modifier.size(10.dp).background(
                                if (device.online) Brand.Success else MaterialTheme.colorScheme.outline, CircleShape,
                            ),
                        )
                        Spacer(Modifier.size(12.dp))
                        Column(Modifier.weight(1f)) {
                            Text(device.name, style = MaterialTheme.typography.titleSmall)
                            Text(
                                listOfNotNull(
                                    platformName(device.platform),
                                    stringResource(if (device.online) R.string.online else R.string.offline),
                                    when (device.trustLevel) {
                                        "full" -> stringResource(R.string.trust_full, until(device.trustFullUntil, forever))
                                        "strict" -> stringResource(R.string.trust_strict)
                                        else -> stringResource(R.string.trust_standard)
                                    },
                                ).joinToString(" · "),
                                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            UpdateControls(
                                device, device.agentVersion, canUpdate, device.id in state.updating,
                                progress = device.update,
                                onUpdate = { confirmUpdate = it },
                            )
                        }
                        Column(horizontalAlignment = Alignment.End) {
                            TextButton(onClick = { editing = device }) { Text(stringResource(R.string.permissions)) }
                            if (device.online) {
                                TextButton(onClick = { onProcesses(device.id) }) { Text(stringResource(R.string.processes_button)) }
                                TextButton(onClick = { onTerminal(device.id) }) { Text(stringResource(R.string.terminal_button)) }
                                TextButton(onClick = { onFiles(device.id) }) { Text(stringResource(R.string.files_button)) }
                            }
                        }
                    }
                    HorizontalDivider()
                }
            }
        }
    }
}

private val TrustOrder = mapOf("strict" to 0, "standard" to 1, "full" to 2)

/**
 * The AI permissions of one device, as in the desktop apps: approval level (strict, standard,
 * autonomous for a time), commands as root, safety net. Widening asks for the account password.
 */
@Composable
fun PermissionsDialog(
    device: Device,
    busy: Boolean,
    onDismiss: () -> Unit,
    onSave: (level: String?, minutes: Int?, root: Boolean, safetyNet: Boolean, password: String?) -> Unit,
) {
    val expired = device.trustLevel == "full" && device.trustFullUntil?.let { runCatching { parseTime(it) }.getOrNull() }
        ?.let { it <= System.currentTimeMillis() } == true
    val currentLevel = when {
        expired -> "standard"
        device.trustLevel == "strict" || device.trustLevel == "full" -> device.trustLevel
        else -> "standard"
    }
    val wasRoot = device.runAs == "root"
    val hadNet = device.safetyNet
    var level by rememberSaveable(device.id) { mutableStateOf(currentLevel) }
    var duration by rememberSaveable(device.id) { mutableStateOf("60") }
    var durationTouched by rememberSaveable(device.id) { mutableStateOf(false) }
    var root by rememberSaveable(device.id) { mutableStateOf(wasRoot) }
    var net by rememberSaveable(device.id) { mutableStateOf(hadNet) }
    var password by rememberSaveable(device.id) { mutableStateOf("") }

    val trustChanged = level != currentLevel || (level == "full" && durationTouched)
    val widens = (trustChanged && (level == "full" || TrustOrder.getValue(level) > TrustOrder.getValue(currentLevel))) ||
        (!wasRoot && root) || (hadNet && !net)
    val changed = trustChanged || root != wasRoot || net != hadNet
    val forever = stringResource(R.string.forever)

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.permissions_title, device.name)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(stringResource(R.string.trust_level), style = MaterialTheme.typography.labelLarge)
                listOf(
                    "strict" to R.string.trust_strict_long,
                    "standard" to R.string.trust_standard_long,
                    "full" to R.string.trust_full_long,
                ).forEach { (value, label) ->
                    Row(Modifier.fillMaxWidth().clickable { level = value }, verticalAlignment = Alignment.CenterVertically) {
                        RadioButton(selected = level == value, onClick = { level = value })
                        Text(stringResource(label), style = MaterialTheme.typography.bodyMedium)
                    }
                }
                if (level == "full") {
                    Text(stringResource(R.string.autonomy_duration), style = MaterialTheme.typography.labelLarge)
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        listOf(
                            "60" to stringResource(R.string.duration_1h),
                            "480" to stringResource(R.string.duration_8h),
                            "1440" to stringResource(R.string.duration_24h),
                            "10080" to stringResource(R.string.duration_7d),
                            "" to forever,
                        ).forEach { (value, label) ->
                            FilterChip(selected = duration == value, onClick = { duration = value; durationTouched = true }, label = { Text(label) })
                        }
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(stringResource(R.string.run_as_root), Modifier.weight(1f))
                    Switch(checked = root, onCheckedChange = { root = it }, enabled = wasRoot || device.rootCapable)
                }
                if (!wasRoot && !device.rootCapable) {
                    Text(stringResource(R.string.root_not_allowed), style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(stringResource(R.string.safety_net), Modifier.weight(1f))
                    Switch(checked = net, onCheckedChange = { net = it })
                }
                if (widens) {
                    OutlinedTextField(
                        value = password, onValueChange = { password = it },
                        label = { Text(stringResource(R.string.password_to_widen)) },
                        singleLine = true, visualTransformation = PasswordVisualTransformation(),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    onSave(if (trustChanged) level else null, duration.toIntOrNull(), root, net, if (widens) password else null)
                },
                enabled = !busy && changed && (!widens || password.isNotEmpty()),
            ) { Text(stringResource(R.string.save)) }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.cancel)) } },
    )
}

fun platformName(platform: String?): String? = when (platform) {
    "windows" -> "Windows"
    "macos" -> "macOS"
    "linux" -> "Linux"
    null, "" -> null
    else -> platform
}

// ---- settings ----

@Composable
fun SettingsScreen(state: UiState, modifier: Modifier, model: AppModel, biometricsAvailable: Boolean, onOpenDashboard: () -> Unit) {
    val context = LocalContext.current
    var biometrics by remember { mutableStateOf(model.confirmWithBiometrics) }
    var confirmSignOut by remember { mutableStateOf(false) }
    val notificationsOn = Notifications.allowed(context)
    Column(modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(Gap), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        state.me?.let { me ->
            Column {
                Text(me.email ?: me.name, style = MaterialTheme.typography.titleMedium)
                Text(
                    listOfNotNull(me.organizationName, me.role.ifEmpty { null }, state.server.removePrefix("https://")).joinToString(" · "),
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
        HorizontalDivider()
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(stringResource(R.string.setting_biometrics))
                Text(
                    stringResource(if (biometricsAvailable) R.string.setting_biometrics_help else R.string.setting_biometrics_unavailable),
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Switch(checked = biometrics, onCheckedChange = { biometrics = it; model.confirmWithBiometrics = it })
        }
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(stringResource(R.string.setting_notifications))
            Text(
                stringResource(
                    when {
                        !notificationsOn -> R.string.notifications_off
                        Push.configured -> R.string.notifications_push
                        else -> R.string.notifications_open_only
                    },
                ),
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            OutlinedButton(onClick = {
                context.startActivity(
                    Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName),
                )
            }) { Text(stringResource(R.string.notification_settings)) }
            OutlinedButton(onClick = { model.testPush() }, enabled = !state.busy) {
                Text(stringResource(R.string.test_push))
            }
        }
        HorizontalDivider()
        OutlinedButton(onClick = onOpenDashboard, modifier = Modifier.fillMaxWidth()) { Text(stringResource(R.string.open_dashboard)) }
        Button(
            onClick = { confirmSignOut = true }, modifier = Modifier.fillMaxWidth(),
            colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error),
        ) { Text(stringResource(R.string.sign_out)) }
        Spacer(Modifier.height(8.dp))
        Text(
            stringResource(R.string.version, BuildConfig.VERSION_NAME),
            style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
    if (confirmSignOut) {
        AlertDialog(
            onDismissRequest = { confirmSignOut = false },
            title = { Text(stringResource(R.string.sign_out)) },
            text = { Text(stringResource(R.string.sign_out_help)) },
            confirmButton = { TextButton(onClick = { confirmSignOut = false; model.signOut() }) { Text(stringResource(R.string.sign_out)) } },
            dismissButton = { TextButton(onClick = { confirmSignOut = false }) { Text(stringResource(R.string.cancel)) } },
        )
    }
}
