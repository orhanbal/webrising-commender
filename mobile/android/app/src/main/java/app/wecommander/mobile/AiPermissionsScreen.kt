package app.wecommander.mobile

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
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
import androidx.compose.ui.unit.dp

private val PermGap = 16.dp

private fun trustTitle(level: String): Int = when (level) {
    Trust.STRICT -> R.string.aip_trust_strict
    Trust.FULL -> R.string.aip_trust_full
    else -> R.string.aip_trust_standard
}

private fun durationLabel(minutes: Int?): Int = when (minutes) {
    60 -> R.string.duration_1h
    240 -> R.string.duration_4h
    1440 -> R.string.duration_24h
    10080 -> R.string.duration_7d
    else -> R.string.aip_no_limit
}

/**
 * "Yapay zekâ yetkileri — <ad>": the same choices as the web dialog (AiPermissions.tsx), inside
 * the app. Widening asks for "Mevcut şifren"; Kaydet sends only what changed.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun AiPermissionsScreen(ref: PermissionRef, permissions: PermissionsState, modifier: Modifier, holder: AiPermissionsModel) {
    LaunchedEffect(ref) { holder.open(ref) }
    val current = permissions.ref == ref
    val subject = permissions.subject.takeIf { current }
    if (subject == null) {
        Box(modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) {
            when {
                current && permissions.loaded && permissions.missing -> Text(
                    stringResource(R.string.aip_missing), color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                current && permissions.loaded && permissions.error != null -> Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(permissions.error, color = MaterialTheme.colorScheme.error)
                    TextButton(onClick = { holder.reload() }) { Text(stringResource(R.string.refresh)) }
                }
                else -> CircularProgressIndicator()
            }
        }
        return
    }
    val now = System.currentTimeMillis()
    val key = ref.encode() + "#" + permissions.revision
    val initial = PermissionDraft.from(subject, now)
    var trust by rememberSaveable(key) { mutableStateOf(initial.trust) }
    // -1: nothing chosen (a subject already on full trust keeps its time limit).
    var duration by rememberSaveable(key) { mutableIntStateOf(-1) }
    var root by rememberSaveable(key) { mutableStateOf(initial.root) }
    var safety by rememberSaveable(key) { mutableStateOf(initial.safetyNet) }
    var power by rememberSaveable(key) { mutableStateOf(initial.allowPower) }
    var password by rememberSaveable(key) { mutableStateOf("") }
    var pattern by rememberSaveable(ref.encode()) { mutableStateOf("") }
    var copied by rememberSaveable(key) { mutableStateOf(false) }
    val draft = PermissionDraft(trust, duration.takeIf { it >= 0 }, root, safety, power)
    val plan = permissionPlan(subject, draft, now)
    val busy = permissions.busy
    val passwordShown = plan.needsPassword || pattern.isNotBlank()
    val context = LocalContext.current
    val warn = Brand.Warning

    Column(
        modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(PermGap),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        Text(
            if (subject.isSsh) stringResource(R.string.aip_intro_ssh, subject.centerName ?: "–")
            else stringResource(R.string.aip_intro_device),
            style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (subject.isSsh && subject.preset == "readonly") {
            Notice(stringResource(R.string.aip_readonly_title), stringResource(R.string.aip_readonly_text), Brand.Accent)
        }
        // Badges: trust, run as, safety net.
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Badge(stringResource(R.string.aip_badge_trust, stringResource(trustTitle(plan.current))), plan.current == Trust.FULL)
                Badge(stringResource(if (subject.showsRoot) R.string.aip_root else R.string.aip_user), subject.showsRoot)
                if (!subject.safetyNet) Badge(stringResource(R.string.aip_badge_net_off), true)
            }
            if (plan.current == Trust.FULL) {
                val until = formatFullUntil(subject.trustFullUntil)
                Text(
                    if (until != null) stringResource(R.string.aip_full_until, until) else stringResource(R.string.aip_full_forever),
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }

        Section(stringResource(R.string.aip_trust_section)) {
            Trust.ALL.forEach { level ->
                val text = when {
                    level == Trust.FULL && subject.isSsh -> R.string.aip_trust_full_ssh_text
                    level == Trust.FULL -> R.string.aip_trust_full_text
                    level == Trust.STRICT -> R.string.aip_trust_strict_text
                    else -> R.string.aip_trust_standard_text
                }
                Choice(
                    selected = trust == level, enabled = !busy, accent = Brand.Accent,
                    title = stringResource(trustTitle(level)) + if (plan.current == level) " · " + stringResource(R.string.aip_now) else "",
                    text = stringResource(text),
                ) { trust = level }
            }
            if (trust == Trust.FULL) {
                Text(stringResource(R.string.aip_duration), style = MaterialTheme.typography.labelLarge)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    PERMISSION_DURATIONS.forEachIndexed { index, minutes ->
                        FilterChip(
                            selected = plan.shownDuration == index, enabled = !busy,
                            onClick = { duration = index }, label = { Text(stringResource(durationLabel(minutes))) },
                        )
                    }
                }
                if (plan.noLimitChosen(draft)) {
                    Text(stringResource(R.string.aip_no_limit_warning), style = MaterialTheme.typography.bodySmall, color = warn)
                }
            }
        }

        Section(stringResource(R.string.aip_run_as_section)) {
            Choice(
                selected = !root, enabled = !busy, accent = Brand.Accent,
                title = stringResource(R.string.aip_user),
                text = stringResource(if (subject.isSsh) R.string.aip_user_ssh_text else R.string.aip_user_device_text),
            ) { root = false }
            Choice(
                selected = root, enabled = !busy && (subject.rootCapable || subject.runAsRoot), accent = warn,
                title = stringResource(R.string.aip_root),
                text = stringResource(if (subject.isSsh) R.string.aip_root_ssh_text else R.string.aip_root_device_text),
            ) { root = true }
            if (!subject.rootCapable && subject.isSsh) {
                Notice(stringResource(R.string.aip_no_sudo_title), stringResource(R.string.aip_no_sudo_text), Brand.Accent)
            }
            if (!subject.rootCapable && !subject.isSsh) {
                Notice(stringResource(R.string.aip_no_root_title), stringResource(R.string.aip_no_root_text), Brand.Accent) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            ALLOW_ROOT_COMMAND, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall,
                            modifier = Modifier.weight(1f)
                                .background(MaterialTheme.colorScheme.surfaceContainerHighest, RoundedCornerShape(8.dp))
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                        )
                        IconButton(onClick = { copied = copyText(context, ALLOW_ROOT_COMMAND) }) {
                            Icon(Icons.Outlined.ContentCopy, stringResource(R.string.aip_copy_command))
                        }
                    }
                    Text(
                        stringResource(R.string.aip_root_hint), style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    if (copied) Text(stringResource(R.string.aip_copied), style = MaterialTheme.typography.bodySmall, color = Brand.Success)
                }
            }
            if (root && plan.runAsChanged) {
                Notice(stringResource(R.string.aip_root_warning_title), stringResource(R.string.aip_root_warning_text), warn)
            }
        }

        Section(stringResource(R.string.aip_safety_section)) {
            Row(Modifier.fillMaxWidth().clickable(enabled = !busy) { safety = !safety }, verticalAlignment = Alignment.Top) {
                Checkbox(checked = safety, onCheckedChange = { safety = it }, enabled = !busy)
                Column(Modifier.weight(1f).padding(top = 12.dp)) {
                    Text(stringResource(R.string.aip_safety_on), fontWeight = FontWeight.SemiBold)
                    Text(
                        stringResource(R.string.aip_safety_text), style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
            if (safety) {
                Row(
                    Modifier.fillMaxWidth().padding(start = 24.dp).clickable(enabled = !busy) { power = !power },
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Checkbox(checked = power, onCheckedChange = { power = it }, enabled = !busy)
                    Text(stringResource(R.string.aip_allow_power), style = MaterialTheme.typography.bodyMedium)
                }
            }
            if (!safety && subject.safetyNet) {
                Notice(stringResource(R.string.aip_safety_off_title), stringResource(R.string.aip_change_mailed), warn)
            }
        }

        Section(stringResource(R.string.aip_allow_section)) {
            Text(
                stringResource(R.string.aip_allow_text), style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (permissions.allowlist.isEmpty()) {
                Text(
                    stringResource(if (subject.isSsh) R.string.aip_allow_empty_ssh else R.string.aip_allow_empty_device),
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            } else {
                permissions.allowlist.forEach { entry ->
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            entry.pattern, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall,
                            modifier = Modifier.weight(1f)
                                .background(MaterialTheme.colorScheme.surfaceContainerHighest, RoundedCornerShape(8.dp))
                                .padding(horizontal = 10.dp, vertical = 6.dp),
                        )
                        TextButton(onClick = { holder.removePattern(entry) }, enabled = !busy) { Text(stringResource(R.string.aip_remove)) }
                    }
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = pattern, onValueChange = { pattern = it.take(ALLOWLIST_PATTERN_MAX) },
                    label = { Text(stringResource(R.string.aip_pattern)) },
                    placeholder = { Text("df -h", fontFamily = FontFamily.Monospace) },
                    singleLine = true, modifier = Modifier.weight(1f),
                )
                OutlinedButton(
                    onClick = {
                        holder.addPattern(pattern, password) { ok ->
                            if (ok) {
                                pattern = ""
                                password = ""
                            }
                        }
                    },
                    enabled = canAddAllowlist(pattern, password, busy),
                ) { Text(stringResource(R.string.aip_add)) }
            }
            if (pattern.isNotBlank() && password.isEmpty()) {
                Text(stringResource(R.string.aip_add_needs_password), style = MaterialTheme.typography.bodySmall, color = warn)
            }
        }

        if (passwordShown) {
            OutlinedTextField(
                value = password, onValueChange = { password = it },
                label = { Text(stringResource(R.string.aip_password)) },
                singleLine = true, visualTransformation = PasswordVisualTransformation(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
                modifier = Modifier.fillMaxWidth(),
            )
        }
        permissions.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        HorizontalDivider()
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Button(
                onClick = { holder.save(draft, password) { ok -> if (ok) password = "" } },
                enabled = canSavePermissions(plan, password, busy),
            ) {
                if (busy) CircularProgressIndicator(Modifier.padding(2.dp), strokeWidth = 2.dp) else Text(stringResource(R.string.save))
            }
            permissions.saved?.let { Text(it, color = Brand.Success, style = MaterialTheme.typography.bodyMedium) }
        }
    }
}

@Composable
private fun Section(title: String, content: @Composable ColumnScope.() -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(title, style = MaterialTheme.typography.titleSmall)
        content()
    }
}

/** A radio option in a bordered box, the title over its description. */
@Composable
private fun Choice(selected: Boolean, enabled: Boolean, accent: Color, title: String, text: String, onSelect: () -> Unit) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = if (selected) accent.copy(alpha = 0.10f) else Color.Transparent,
        border = BorderStroke(1.dp, if (selected) accent else MaterialTheme.colorScheme.outlineVariant),
        modifier = Modifier.fillMaxWidth().clickable(enabled = enabled, onClick = onSelect),
    ) {
        Row(Modifier.padding(end = 12.dp, top = 4.dp, bottom = 8.dp), verticalAlignment = Alignment.Top) {
            RadioButton(selected = selected, onClick = onSelect, enabled = enabled)
            Column(Modifier.weight(1f).padding(top = 12.dp)) {
                Text(
                    title, fontWeight = FontWeight.SemiBold,
                    color = if (enabled) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(text, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

@Composable
private fun Badge(text: String, warn: Boolean) {
    val color = if (warn) Brand.Warning else MaterialTheme.colorScheme.onSurface
    Text(
        text, style = MaterialTheme.typography.labelMedium, color = color,
        modifier = Modifier
            .background(if (warn) Brand.Warning.copy(alpha = 0.14f) else MaterialTheme.colorScheme.surfaceContainerHigh, RoundedCornerShape(50))
            .padding(horizontal = 10.dp, vertical = 4.dp),
    )
}

/** An info or warning box: title, text and optional extra content. */
@Composable
private fun Notice(title: String, text: String, tone: Color, extra: (@Composable ColumnScope.() -> Unit)? = null) {
    Surface(
        shape = RoundedCornerShape(12.dp), color = tone.copy(alpha = 0.10f), border = BorderStroke(1.dp, tone.copy(alpha = 0.6f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(title, fontWeight = FontWeight.SemiBold, color = tone)
            Text(text, style = MaterialTheme.typography.bodySmall)
            extra?.invoke(this)
        }
    }
}

private fun copyText(context: Context, text: String): Boolean = runCatching {
    (context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager)
        ?.setPrimaryClip(ClipData.newPlainText("WECOMMANDER", text))
}.isSuccess
