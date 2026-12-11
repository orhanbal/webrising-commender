package app.wecommander.mobile

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TimeInput
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.material3.rememberTimePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay
import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.ZoneOffset

private val TaskGap = 16.dp

/** The pages of the screen: the list, one task's runs, or the create/edit form. */
private sealed class TaskPage {
    object List : TaskPage()
    data class Runs(val task: ScheduledTask) : TaskPage()
    data class Edit(val task: ScheduledTask?) : TaskPage()
}

/**
 * Zamanlanmış görevler: the workspace's tasks (as on Windows and macOS). Owner and admin turn a task
 * on or off, run it now, delete it, create and edit it; every role sees the list and the runs.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ScheduledTasksScreen(state: UiState, scheduled: ScheduledState, modifier: Modifier, model: AppModel) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { model.runScheduled() }
    }
    var page by remember { mutableStateOf<TaskPage>(TaskPage.List) }
    BackHandler(enabled = page != TaskPage.List) { page = TaskPage.List }
    when (val current = page) {
        TaskPage.List -> TaskList(
            state, scheduled, modifier, model,
            onRuns = { page = TaskPage.Runs(it) },
            onEdit = { page = TaskPage.Edit(it) },
        )
        is TaskPage.Runs -> TaskRuns(current.task, modifier, model, onClose = { page = TaskPage.List })
        is TaskPage.Edit -> TaskEditor(state, scheduled, current.task, modifier, model, onClose = { page = TaskPage.List })
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun TaskList(
    state: UiState,
    scheduled: ScheduledState,
    modifier: Modifier,
    model: AppModel,
    onRuns: (ScheduledTask) -> Unit,
    onEdit: (ScheduledTask?) -> Unit,
) {
    val canEdit = canEditTasks(state.me?.role)
    var deleting by remember { mutableStateOf<ScheduledTask?>(null) }
    val names = state.devices.associate { it.id.lowercase() to it.name }
    PullToRefreshBox(isRefreshing = scheduled.refreshing, onRefresh = { model.refreshScheduled() }, modifier = modifier.fillMaxSize()) {
        LazyColumn(
            Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = TaskGap, end = TaskGap, top = 8.dp, bottom = TaskGap),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            item(key = "head") {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        stringResource(R.string.tasks_subtitle), style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    if (!canEdit) {
                        Text(stringResource(R.string.tasks_read_only), style = MaterialTheme.typography.bodySmall, color = Brand.Warning)
                    }
                    Button(onClick = { onEdit(null) }, enabled = canEdit, modifier = Modifier.fillMaxWidth()) {
                        Text(stringResource(R.string.tasks_new))
                    }
                }
            }
            when {
                !scheduled.loaded -> item(key = "loading") {
                    Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                }
                scheduled.error != null && scheduled.tasks.isEmpty() -> item(key = "error") {
                    Text(scheduled.error, color = Brand.Warning, modifier = Modifier.padding(vertical = 24.dp))
                }
                else -> {
                    scheduled.error?.let { error ->
                        item(key = "error") { Text(error, color = Brand.Warning, style = MaterialTheme.typography.bodySmall) }
                    }
                    if (scheduled.tasks.isEmpty()) {
                        item(key = "empty") {
                            Text(
                                stringResource(R.string.tasks_empty), color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(vertical = 24.dp),
                            )
                        }
                    }
                    items(scheduled.tasks, key = { it.id }) { task ->
                        TaskCard(
                            task, targetLabel(task.target, task.targetLabel, names), canEdit, busy = task.id in scheduled.busy,
                            onToggle = { model.setTaskEnabled(task, it) },
                            onRun = { model.runTaskNow(task) },
                            onRuns = { onRuns(task) },
                            onEdit = { onEdit(task) },
                            onDelete = { deleting = task },
                        )
                    }
                }
            }
        }
    }
    deleting?.let { task ->
        AlertDialog(
            onDismissRequest = { deleting = null },
            title = { Text(stringResource(R.string.task_delete_title, task.name)) },
            text = { Text(stringResource(R.string.task_delete_body)) },
            confirmButton = {
                TextButton(onClick = { deleting = null; model.deleteTask(task) }) {
                    Text(stringResource(R.string.task_delete), color = Brand.Danger)
                }
            },
            dismissButton = { TextButton(onClick = { deleting = null }) { Text(stringResource(R.string.cancel)) } },
        )
    }
}

@Composable
private fun targetLabel(target: TaskTarget, serverLabel: String?, names: Map<String, String>): String = if (target.isSsh) {
    stringResource(R.string.task_target_ssh, target.hostLabel ?: target.hostId ?: "?")
} else {
    stringResource(
        R.string.task_target_device,
        serverLabel ?: target.deviceId?.lowercase()?.let(names::get) ?: stringResource(R.string.task_unknown_device),
    )
}

@Composable
fun scheduleText(schedule: TaskSchedule): String = when (val words = describeSchedule(schedule)) {
    is ScheduleWords.Daily -> stringResource(R.string.sched_daily, words.time)
    is ScheduleWords.Weekdays -> stringResource(R.string.sched_weekdays, words.time)
    is ScheduleWords.Weekend -> stringResource(R.string.sched_weekend, words.time)
    is ScheduleWords.Weekly -> stringResource(R.string.sched_weekly, dayName(words.day), words.time)
    is ScheduleWords.Monthly -> stringResource(R.string.sched_monthly, words.day, words.time)
    is ScheduleWords.EveryMinutes -> pluralStringResource(R.plurals.sched_every_minutes, words.minutes, words.minutes)
    is ScheduleWords.EveryHours -> pluralStringResource(R.plurals.sched_every_hours, words.hours, words.hours)
    is ScheduleWords.EveryDays -> pluralStringResource(R.plurals.sched_every_days, words.days, words.days)
    is ScheduleWords.HourlyAt -> stringResource(R.string.sched_hourly_at, words.minute)
    is ScheduleWords.Once -> if (words.at == null) stringResource(R.string.sched_once_unknown) else stringResource(R.string.sched_once, taskTime(words.at))
    is ScheduleWords.Cron -> stringResource(R.string.sched_cron, words.expr)
}

@Composable
private fun dayName(day: DayOfWeek): String = stringResource(
    when (day) {
        DayOfWeek.MONDAY -> R.string.day_monday
        DayOfWeek.TUESDAY -> R.string.day_tuesday
        DayOfWeek.WEDNESDAY -> R.string.day_wednesday
        DayOfWeek.THURSDAY -> R.string.day_thursday
        DayOfWeek.FRIDAY -> R.string.day_friday
        DayOfWeek.SATURDAY -> R.string.day_saturday
        DayOfWeek.SUNDAY -> R.string.day_sunday
    },
)

@Composable
private fun statusText(status: String?): String = when (status) {
    "succeeded" -> stringResource(R.string.run_succeeded)
    "failed" -> stringResource(R.string.run_failed)
    "missed" -> stringResource(R.string.run_missed)
    "running" -> stringResource(R.string.run_running)
    "queued" -> stringResource(R.string.run_queued)
    "skipped" -> stringResource(R.string.run_skipped)
    "cancelled" -> stringResource(R.string.run_cancelled)
    null, "" -> stringResource(R.string.run_never)
    else -> status
}

private fun toneColor(tone: RunTone, muted: Color): Color = when (tone) {
    RunTone.Good -> Brand.Success
    RunTone.Bad -> Brand.Danger
    RunTone.Warn -> Brand.Warning
    RunTone.Busy -> Brand.Accent
    RunTone.None -> muted
}

@Composable
private fun RunBadge(status: String?) {
    val color = toneColor(runTone(status), MaterialTheme.colorScheme.onSurfaceVariant)
    Surface(shape = MaterialTheme.shapes.small, color = color.copy(alpha = 0.14f), border = BorderStroke(1.dp, color.copy(alpha = 0.5f))) {
        Text(statusText(status), color = color, style = MaterialTheme.typography.labelMedium, modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp))
    }
}

@Composable
private fun TaskCard(
    task: ScheduledTask,
    target: String,
    canEdit: Boolean,
    busy: Boolean,
    onToggle: (Boolean) -> Unit,
    onRun: () -> Unit,
    onRuns: () -> Unit,
    onEdit: () -> Unit,
    onDelete: () -> Unit,
) {
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    Card(
        Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.large,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Column(Modifier.padding(start = TaskGap, end = 8.dp, top = 12.dp, bottom = 4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    task.name, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Switch(checked = task.enabled, onCheckedChange = onToggle, enabled = canEdit && !busy)
            }
            Text("$target · ${scheduleText(task.schedule)}", style = MaterialTheme.typography.bodySmall, color = muted)
            Text(
                when {
                    !task.enabled -> stringResource(R.string.task_off)
                    task.nextRunAt != null -> stringResource(R.string.task_next, taskTime(task.nextRunAt))
                    else -> stringResource(R.string.task_no_next)
                },
                style = MaterialTheme.typography.bodySmall, color = muted,
            )
            Text(
                task.command, style = MaterialTheme.typography.bodySmall, color = muted, fontFamily = FontFamily.Monospace,
                maxLines = 2, overflow = TextOverflow.Ellipsis,
            )
            Row(verticalAlignment = Alignment.CenterVertically) {
                RunBadge(task.lastRun?.status)
                task.lastRun?.shownAt?.let {
                    Spacer(Modifier.width(8.dp))
                    Text(stringResource(R.string.task_last, taskTime(it)), style = MaterialTheme.typography.labelSmall, color = muted)
                }
                Spacer(Modifier.weight(1f))
                if (busy) CircularProgressIndicator(Modifier.size(18.dp).padding(end = 4.dp), strokeWidth = 2.dp)
                IconButton(onClick = onRun, enabled = canEdit && !busy) {
                    Icon(Icons.Outlined.PlayArrow, stringResource(R.string.task_run_now))
                }
                IconButton(onClick = onRuns) { Icon(Icons.Outlined.History, stringResource(R.string.task_history)) }
                IconButton(onClick = onEdit, enabled = canEdit && !busy) { Icon(Icons.Outlined.Edit, stringResource(R.string.task_edit)) }
                IconButton(onClick = onDelete, enabled = canEdit && !busy) {
                    Icon(Icons.Outlined.Delete, stringResource(R.string.task_delete))
                }
            }
        }
    }
}

// ---- runs ----

@Composable
private fun TaskRuns(task: ScheduledTask, modifier: Modifier, model: AppModel, onClose: () -> Unit) {
    var runs by remember { mutableStateOf<List<TaskRun>?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var open by remember { mutableStateOf<String?>(null) }
    var reload by remember { mutableIntStateOf(0) }
    LaunchedEffect(task.id, reload) {
        model.taskRuns(task).onSuccess {
            runs = it
            error = null
            if (open == null) open = it.firstOrNull()?.id
        }.onFailure { error = model.taskErrorText(it) }
    }
    val muted = MaterialTheme.colorScheme.onSurfaceVariant
    LazyColumn(
        modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = TaskGap, end = TaskGap, top = 8.dp, bottom = TaskGap),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        item(key = "head") {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    stringResource(R.string.runs_title, task.name), style = MaterialTheme.typography.titleMedium,
                    modifier = Modifier.weight(1f),
                )
                TextButton(onClick = { reload++ }) { Text(stringResource(R.string.refresh)) }
                TextButton(onClick = onClose) { Text(stringResource(R.string.close)) }
            }
        }
        val list = runs
        when {
            error != null -> item(key = "error") { Text(error.orEmpty(), color = Brand.Warning) }
            list == null -> item(key = "loading") {
                Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
            }
            list.isEmpty() -> item(key = "empty") { Text(stringResource(R.string.runs_empty), color = muted) }
            else -> {
                item(key = "hint") {
                    Text(stringResource(R.string.runs_output_title), style = MaterialTheme.typography.labelSmall, color = muted)
                }
                items(list, key = { it.id }) { run ->
                    Card(
                        Modifier.fillMaxWidth().clickable { open = if (open == run.id) null else run.id },
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerHigh),
                        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
                    ) {
                        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Row(
                                Modifier.horizontalScroll(rememberScrollState()),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                RunBadge(run.status)
                                Text(taskTime(run.startedAt ?: run.scheduledFor), style = MaterialTheme.typography.bodySmall)
                                Text(
                                    stringResource(if (run.trigger == "manual") R.string.run_manual else R.string.run_on_time),
                                    style = MaterialTheme.typography.bodySmall, color = muted,
                                )
                                run.exitCode?.let { Text(stringResource(R.string.run_exit, it), style = MaterialTheme.typography.bodySmall, color = muted) }
                                run.durationSeconds?.let {
                                    Text(stringResource(R.string.run_seconds, it), style = MaterialTheme.typography.bodySmall, color = muted)
                                }
                            }
                            if (open == run.id) {
                                Surface(color = MaterialTheme.colorScheme.background, shape = MaterialTheme.shapes.small, modifier = Modifier.fillMaxWidth()) {
                                    SelectionContainer {
                                        Text(
                                            listOfNotNull(
                                                run.error?.takeIf { it.isNotBlank() }?.let { stringResource(R.string.run_error, it) },
                                                run.output?.takeIf { it.isNotEmpty() } ?: stringResource(R.string.run_no_output),
                                            ).joinToString("\n\n"),
                                            fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall,
                                            modifier = Modifier.heightIn(max = 360.dp).verticalScroll(rememberScrollState())
                                                .horizontalScroll(rememberScrollState()).padding(10.dp),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

// ---- create / edit ----

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun TaskEditor(
    state: UiState,
    scheduled: ScheduledState,
    existing: ScheduledTask?,
    modifier: Modifier,
    model: AppModel,
    onClose: () -> Unit,
) {
    val start = remember(existing?.id) { existing?.let(TaskDraft::from) ?: TaskDraft(timezone = defaultTaskZone()) }
    var name by remember { mutableStateOf(start.name) }
    var description by remember { mutableStateOf(start.description) }
    var command by remember { mutableStateOf(start.command) }
    var timezone by remember { mutableStateOf(start.timezone) }
    var timeout by remember { mutableStateOf(start.timeoutSec.toString()) }
    var notify by remember { mutableStateOf(start.notify) }
    var enabled by remember { mutableStateOf(start.enabled) }
    var form by remember { mutableStateOf(ScheduleForm.from(start.schedule)) }
    var minutesText by remember { mutableStateOf(form.minutes.toString()) }
    var problem by remember { mutableStateOf<String?>(null) }
    var confirming by remember { mutableStateOf<TaskDraft?>(null) }
    val fallbackAt = remember { System.currentTimeMillis() + 3_600_000L }

    // Targets: the workspace's devices; an existing task keeps its own target listed (an SSH host too).
    val names = state.devices.associate { it.id.lowercase() to it.name }
    val deviceTargets = state.devices.sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.name })
        .map { TaskTarget.device(it.id) to stringResource(R.string.task_target_device, it.name) }
    val targets = buildList {
        val current = start.target
        if (current != null && deviceTargets.none { it.first.sameAs(current) }) {
            add(current to targetLabel(current, existing?.targetLabel, names))
        }
        addAll(deviceTargets)
    }
    var target by remember { mutableStateOf(start.target ?: targets.firstOrNull()?.first) }

    val schedule = form.copy(minutes = minutesText.toIntOrNull() ?: 0).toSchedule(fallbackAt)
    fun draft() = TaskDraft(
        name = name, description = description, target = target, command = command, schedule = schedule,
        timezone = timezone.trim().ifEmpty { defaultTaskZone() }, enabled = enabled,
        timeoutSec = timeout.trim().toIntOrNull() ?: -1, notify = notify,
    )

    // The live preview asks the server (it knows cron and time zones), after a short pause.
    var preview by remember { mutableStateOf("") }
    val calculating = stringResource(R.string.preview_calculating)
    val noMore = stringResource(R.string.preview_none)
    val cronShape = stringResource(R.string.problem_cron)
    val invalid = stringResource(R.string.preview_invalid, "%s")
    val words = scheduleText(schedule)
    LaunchedEffect(schedule, timezone) {
        if (schedule.kind == "cron" && !cronLooksValid(schedule.expr)) {
            preview = cronShape
            return@LaunchedEffect
        }
        if (schedule.kind == "interval" && (schedule.minutes ?: 0) !in 5..10_080) {
            preview = words
            return@LaunchedEffect
        }
        preview = "$words\n$calculating"
        delay(500)
        model.previewSchedule(schedule, timezone.trim().ifEmpty { defaultTaskZone() })
            .onSuccess { next -> preview = if (next.isEmpty()) "$words\n$noMore" else words + "\n" + next.joinToString("\n") { taskTime(it) } }
            .onFailure { e ->
                preview = if (e is Api.Error.Http && e.status == 400) invalid.replace("%s", e.serverMessage ?: e.code)
                else model.taskErrorText(e)
            }
    }

    val problemTexts = draftProblemTexts()
    Column(
        modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(TaskGap),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(
            stringResource(if (existing == null) R.string.task_new_title else R.string.task_edit_title),
            style = MaterialTheme.typography.titleLarge,
        )
        OutlinedTextField(
            name, { name = it.take(80) }, label = { Text(stringResource(R.string.field_name)) },
            placeholder = { Text(stringResource(R.string.field_name_hint)) }, singleLine = true, modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            description, { description = it.take(500) }, label = { Text(stringResource(R.string.field_description)) },
            modifier = Modifier.fillMaxWidth(),
        )
        Picker(
            label = stringResource(R.string.field_target),
            value = targets.firstOrNull { it.first.sameAs(target) }?.second ?: stringResource(R.string.target_none),
            options = targets.map { it.second },
            onPick = { target = targets[it].first },
        )
        target?.let {
            Text(
                stringResource(if (it.isSsh) R.string.target_hint_ssh else R.string.target_hint_device),
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        OutlinedTextField(
            command, { command = it.take(4000) }, label = { Text(stringResource(R.string.field_command)) },
            placeholder = { Text("/usr/local/bin/backup.sh") },
            textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
            minLines = 3, modifier = Modifier.fillMaxWidth(),
        )

        Text(stringResource(R.string.field_schedule), style = MaterialTheme.typography.labelLarge)
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            ScheduleMode.entries.forEach { mode ->
                FilterChip(
                    selected = form.mode == mode, onClick = { form = form.copy(mode = mode) },
                    label = {
                        Text(
                            stringResource(
                                when (mode) {
                                    ScheduleMode.Daily -> R.string.mode_daily
                                    ScheduleMode.Weekly -> R.string.mode_weekly
                                    ScheduleMode.Interval -> R.string.mode_interval
                                    ScheduleMode.Once -> R.string.mode_once
                                    ScheduleMode.Cron -> R.string.mode_cron
                                },
                            ),
                        )
                    },
                )
            }
        }
        when (form.mode) {
            ScheduleMode.Daily, ScheduleMode.Weekly -> {
                if (form.mode == ScheduleMode.Weekly) {
                    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        WEEK_ORDER.forEach { day ->
                            FilterChip(selected = form.day == day, onClick = { form = form.copy(day = day) }, label = { Text(dayName(day)) })
                        }
                    }
                }
                TimeButton(stringResource(R.string.field_time), form.hour, form.minute) { h, m -> form = form.copy(hour = h, minute = m) }
            }
            ScheduleMode.Interval -> OutlinedTextField(
                minutesText, { minutesText = it.filter(Char::isDigit).take(5) },
                label = { Text(stringResource(R.string.field_minutes)) }, singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number), modifier = Modifier.fillMaxWidth(),
            )
            ScheduleMode.Once -> {
                val zone = ZoneId.systemDefault()
                val at = Instant.ofEpochMilli(form.at ?: fallbackAt).atZone(zone)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    DateButton(stringResource(R.string.field_date), at.toLocalDate()) { date ->
                        form = form.copy(at = date.atTime(at.toLocalTime()).atZone(zone).toInstant().toEpochMilli())
                    }
                    TimeButton(stringResource(R.string.field_time), at.hour, at.minute) { h, m ->
                        form = form.copy(at = at.toLocalDate().atTime(LocalTime.of(h, m)).atZone(zone).toInstant().toEpochMilli())
                    }
                }
            }
            ScheduleMode.Cron -> OutlinedTextField(
                form.expr, { form = form.copy(expr = it.take(200)) }, label = { Text(stringResource(R.string.field_cron)) },
                placeholder = { Text("0 3 * * *") }, singleLine = true,
                textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace), modifier = Modifier.fillMaxWidth(),
            )
        }
        OutlinedTextField(
            timezone, { timezone = it.take(64) }, label = { Text(stringResource(R.string.field_timezone)) }, singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        Text(stringResource(R.string.preview_title), style = MaterialTheme.typography.labelLarge)
        Text(preview, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        HorizontalDivider()
        OutlinedTextField(
            timeout, { timeout = it.filter(Char::isDigit).take(4) }, label = { Text(stringResource(R.string.field_timeout)) },
            singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number), modifier = Modifier.fillMaxWidth(),
        )
        val notifyLabels = TASK_NOTIFY_VALUES.map { notifyLabel(it) }
        Picker(
            label = stringResource(R.string.field_notify),
            value = notifyLabel(notify),
            options = notifyLabels,
            onPick = { notify = TASK_NOTIFY_VALUES[it] },
        )
        Row(Modifier.fillMaxWidth().clickable { enabled = !enabled }, verticalAlignment = Alignment.CenterVertically) {
            Checkbox(checked = enabled, onCheckedChange = { enabled = it })
            Text(stringResource(R.string.field_enabled))
        }
        problem?.let { Text(it, color = Brand.Danger) }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton(onClick = onClose, enabled = !scheduled.saving) { Text(stringResource(R.string.cancel)) }
            Spacer(Modifier.weight(1f))
            Button(
                onClick = {
                    val next = draft()
                    val why = next.validate(System.currentTimeMillis())
                    if (why != null) problem = problemTexts.getValue(why) else {
                        problem = null
                        confirming = next
                    }
                },
                enabled = !scheduled.saving,
            ) {
                if (scheduled.saving) CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                else Text(stringResource(R.string.task_continue))
            }
        }
    }

    // The exact command and target before anything is saved; a server error returns to the form.
    confirming?.let { next ->
        val targetText = targets.firstOrNull { it.first.sameAs(next.target) }?.second.orEmpty()
        AlertDialog(
            onDismissRequest = { confirming = null },
            title = { Text(stringResource(R.string.task_confirm_title)) },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(stringResource(R.string.task_confirm_body))
                    Text(stringResource(R.string.task_confirm_target, targetText), style = MaterialTheme.typography.titleSmall)
                    Text(stringResource(R.string.task_confirm_schedule, scheduleText(next.schedule), next.timezone))
                    Text(stringResource(R.string.task_confirm_command), color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Surface(color = MaterialTheme.colorScheme.background, shape = MaterialTheme.shapes.small, modifier = Modifier.fillMaxWidth()) {
                        Text(next.command, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(10.dp))
                    }
                    Text(
                        stringResource(R.string.task_confirm_timeout, next.timeoutSec, notifyLabel(next.notify)),
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    if (!next.enabled) {
                        Text(
                            stringResource(R.string.task_confirm_disabled),
                            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = {
                    confirming = null
                    model.saveTask(existing, next) { error -> if (error == null) onClose() else problem = error }
                }) { Text(stringResource(if (existing == null) R.string.task_create else R.string.save)) }
            },
            dismissButton = { TextButton(onClick = { confirming = null }) { Text(stringResource(R.string.task_back)) } },
        )
    }
}

@Composable
private fun notifyLabel(value: String): String = stringResource(
    when (value) {
        "always" -> R.string.notify_always
        "never" -> R.string.notify_never
        else -> R.string.notify_failure
    },
)

@Composable
private fun draftProblemTexts(): Map<DraftProblem, String> = mapOf(
    DraftProblem.Name to stringResource(R.string.problem_name),
    DraftProblem.Target to stringResource(R.string.problem_target),
    DraftProblem.Command to stringResource(R.string.problem_command),
    DraftProblem.CommandTooLong to stringResource(R.string.problem_command_long),
    DraftProblem.Timeout to stringResource(R.string.problem_timeout),
    DraftProblem.Notify to stringResource(R.string.problem_notify),
    DraftProblem.Interval to stringResource(R.string.problem_interval),
    DraftProblem.OncePast to stringResource(R.string.problem_once),
    DraftProblem.Cron to stringResource(R.string.problem_cron),
)

/** A labelled button that opens a menu of [options]. */
@Composable
private fun Picker(label: String, value: String, options: List<String>, onPick: (Int) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(label, style = MaterialTheme.typography.labelLarge)
        Box {
            OutlinedButton(onClick = { open = true }, enabled = options.isNotEmpty(), modifier = Modifier.fillMaxWidth()) {
                Text(value, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                Text("▾")
            }
            DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
                options.forEachIndexed { index, option ->
                    DropdownMenuItem(text = { Text(option) }, onClick = { open = false; onPick(index) })
                }
            }
        }
    }
}

/** "Saat 03:00": opens a 24-hour time input. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun TimeButton(label: String, hour: Int, minute: Int, onPick: (Int, Int) -> Unit) {
    var open by remember { mutableStateOf(false) }
    OutlinedButton(onClick = { open = true }) { Text("$label ${clock(hour, minute)}") }
    if (open) {
        val picker = rememberTimePickerState(initialHour = hour, initialMinute = minute, is24Hour = true)
        AlertDialog(
            onDismissRequest = { open = false },
            title = { Text(label) },
            text = { TimeInput(state = picker) },
            confirmButton = { TextButton(onClick = { open = false; onPick(picker.hour, picker.minute) }) { Text(stringResource(R.string.done)) } },
            dismissButton = { TextButton(onClick = { open = false }) { Text(stringResource(R.string.cancel)) } },
        )
    }
}

/** "Tarih 20.11.2026": opens a date picker. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun DateButton(label: String, date: LocalDate, onPick: (LocalDate) -> Unit) {
    var open by remember { mutableStateOf(false) }
    OutlinedButton(onClick = { open = true }) {
        Text("$label ${String.format(java.util.Locale.ROOT, "%02d.%02d.%04d", date.dayOfMonth, date.monthValue, date.year)}")
    }
    if (open) {
        // The picker works in UTC midnights.
        val picker = rememberDatePickerState(initialSelectedDateMillis = date.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli())
        DatePickerDialog(
            onDismissRequest = { open = false },
            confirmButton = {
                TextButton(onClick = {
                    open = false
                    picker.selectedDateMillis?.let { onPick(Instant.ofEpochMilli(it).atZone(ZoneOffset.UTC).toLocalDate()) }
                }) { Text(stringResource(R.string.done)) }
            },
            dismissButton = { TextButton(onClick = { open = false }) { Text(stringResource(R.string.cancel)) } },
        ) { DatePicker(state = picker) }
    }
}
