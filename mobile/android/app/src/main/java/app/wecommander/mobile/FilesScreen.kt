package app.wecommander.mobile

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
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
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.InsertDriveFile
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.QuestionMark
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

private val FilesGap = 16.dp

private sealed interface NamePrompt {
    data object NewFolder : NamePrompt
    data object NewFile : NamePrompt
    data class Rename(val item: FileItem) : NamePrompt
}

/**
 * Dosyalar: the device's allowed folders (a shared SSH server: its home folder and "/"), then their
 * contents (folders first); a text file opens in an editor. Modifying actions follow the role and the
 * device's own "file writes" switch (false for an SSH server shared read-only: browse and read only).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FilesScreen(target: PermissionRef, state: UiState, files: FilesState, modifier: Modifier, workspace: DeviceWorkspace) {
    LaunchedEffect(target) { workspace.openFiles(target) }
    val current = files.ref == target
    val role = state.me?.role
    val canEdit = files.fileWrites && canEditFilesRole(role)
    val canDelete = files.fileWrites && canDeleteFilesRole(role)
    val ssh = target.kind == PermissionKind.Ssh
    var prompt by remember { mutableStateOf<NamePrompt?>(null) }
    var confirmDelete by remember { mutableStateOf<FileItem?>(null) }

    val opened = files.opened
    if (current && opened != null) {
        FileEditor(opened, files.saving, canEdit = canEdit, modifier = modifier, workspace = workspace)
    } else {
        PullToRefreshBox(isRefreshing = files.refreshing, onRefresh = { workspace.refreshFiles() }, modifier = modifier.fillMaxSize()) {
            LazyColumn(
                Modifier.fillMaxSize(),
                contentPadding = PaddingValues(top = 4.dp, bottom = FilesGap),
            ) {
                item(key = "header") {
                    Column(Modifier.padding(horizontal = FilesGap, vertical = 6.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        val path = files.path
                        val root = files.root
                        if (current && path != null && root != null) {
                            Text(
                                breadcrumb(path, root), style = MaterialTheme.typography.bodySmall,
                                fontFamily = FontFamily.Monospace, color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 2, overflow = TextOverflow.Ellipsis,
                            )
                            Row(
                                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                OutlinedButton(onClick = { workspace.filesBack() }) { Text(stringResource(R.string.files_up)) }
                                if (canEdit) {
                                    OutlinedButton(onClick = { prompt = NamePrompt.NewFolder }, enabled = !files.busy) {
                                        Text(stringResource(R.string.files_new_folder))
                                    }
                                    OutlinedButton(onClick = { prompt = NamePrompt.NewFile }, enabled = !files.busy) {
                                        Text(stringResource(R.string.files_new_file))
                                    }
                                }
                            }
                        } else if (current && files.loaded && files.error == null) {
                            Text(
                                stringResource(if (ssh) R.string.files_roots_help_ssh else R.string.files_roots_help),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        if (current && files.loaded && !files.fileWrites && files.error == null) {
                            Text(
                                stringResource(if (ssh) R.string.ssh_readonly_notice else R.string.files_writes_off),
                                style = MaterialTheme.typography.bodySmall, color = Brand.Warning,
                            )
                        }
                        if (files.busy || files.opening) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                                Text(stringResource(R.string.files_working), style = MaterialTheme.typography.bodySmall)
                            }
                        }
                    }
                }
                when {
                    !current || !files.loaded -> item(key = "loading") {
                        Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                    }
                    files.error != null -> item(key = "error") {
                        Text(
                            files.error, color = Brand.Warning, style = MaterialTheme.typography.bodyMedium,
                            modifier = Modifier.fillMaxWidth().padding(horizontal = FilesGap, vertical = 24.dp),
                        )
                    }
                    files.path == null -> {
                        if (files.roots.isEmpty()) {
                            item(key = "no-roots") {
                                Text(
                                    stringResource(R.string.files_no_roots), color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.fillMaxWidth().padding(horizontal = FilesGap, vertical = 24.dp),
                                )
                            }
                        }
                        items(files.roots, key = { "root:$it" }) { root ->
                            FileRow(
                                FileItem(root, root, FileType.Directory, null), title = root,
                                onClick = { workspace.enterFolder(root, root) },
                            )
                        }
                    }
                    else -> {
                        item(key = "count") {
                            Text(
                                pluralStringResource(R.plurals.files_count, files.items.size, files.items.size),
                                style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(horizontal = FilesGap, vertical = 4.dp),
                            )
                        }
                        if (files.items.isEmpty()) {
                            item(key = "empty") {
                                Text(
                                    stringResource(R.string.files_empty), color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.fillMaxWidth().padding(horizontal = FilesGap, vertical = 24.dp),
                                )
                            }
                        }
                        items(files.items, key = { "item:${it.path}" }) { item ->
                            FileRow(
                                item, title = item.name,
                                onClick = {
                                    when (item.type) {
                                        FileType.Directory -> workspace.enterFolder(files.root ?: item.path, item.path)
                                        FileType.File -> workspace.openFile(item)
                                        FileType.Other -> {}
                                    }
                                },
                                onRename = if (canEdit && !files.busy) ({ prompt = NamePrompt.Rename(item) }) else null,
                                onDelete = if (canDelete && !files.busy) ({ confirmDelete = item }) else null,
                            )
                        }
                    }
                }
            }
        }
    }

    prompt?.let { p ->
        NameDialog(
            title = stringResource(
                when (p) {
                    NamePrompt.NewFolder -> R.string.files_new_folder
                    NamePrompt.NewFile -> R.string.files_new_file
                    is NamePrompt.Rename -> R.string.files_rename
                },
            ),
            initial = (p as? NamePrompt.Rename)?.item?.name.orEmpty(),
            onDismiss = { prompt = null },
        ) { name ->
            prompt = null
            when (p) {
                NamePrompt.NewFolder -> workspace.makeFolder(name)
                NamePrompt.NewFile -> workspace.newFile(name)
                is NamePrompt.Rename -> workspace.rename(p.item, name)
            }
        }
    }
    confirmDelete?.let { item ->
        AlertDialog(
            onDismissRequest = { confirmDelete = null },
            title = { Text(stringResource(R.string.files_delete)) },
            text = {
                Text(
                    stringResource(if (item.isDirectory) R.string.files_delete_folder_confirm else R.string.files_delete_confirm, item.name),
                )
            },
            confirmButton = {
                TextButton(onClick = { confirmDelete = null; workspace.delete(item) }) {
                    Text(stringResource(R.string.files_delete), color = Brand.Danger)
                }
            },
            dismissButton = { TextButton(onClick = { confirmDelete = null }) { Text(stringResource(R.string.cancel)) } },
        )
    }
    if (current && files.confirmDiscard) {
        AlertDialog(
            onDismissRequest = { workspace.keepEditing() },
            title = { Text(stringResource(R.string.files_discard_title)) },
            text = { Text(stringResource(R.string.files_discard_body)) },
            confirmButton = {
                TextButton(onClick = { workspace.discardEdits() }) { Text(stringResource(R.string.files_discard), color = Brand.Danger) }
            },
            dismissButton = { TextButton(onClick = { workspace.keepEditing() }) { Text(stringResource(R.string.files_keep_editing)) } },
        )
    }
}

@Composable
private fun FileRow(item: FileItem, title: String, onClick: () -> Unit, onRename: (() -> Unit)? = null, onDelete: (() -> Unit)? = null) {
    var menu by remember { mutableStateOf(false) }
    Row(
        Modifier.fillMaxWidth().clickable(enabled = item.type != FileType.Other, onClick = onClick)
            .padding(start = FilesGap, end = 4.dp, top = 10.dp, bottom = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            when (item.type) {
                FileType.Directory -> Icons.Outlined.Folder
                FileType.File -> Icons.AutoMirrored.Outlined.InsertDriveFile
                FileType.Other -> Icons.Outlined.QuestionMark
            },
            null, tint = if (item.isDirectory) Brand.Accent else MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (item.type == FileType.File) {
                item.size?.let {
                    Text(formatBytes(it), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
        if (onRename != null || onDelete != null) {
            Box {
                IconButton(onClick = { menu = true }) { Icon(Icons.Outlined.MoreVert, stringResource(R.string.files_actions)) }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    onRename?.let {
                        DropdownMenuItem(text = { Text(stringResource(R.string.files_rename)) }, onClick = { menu = false; it() })
                    }
                    onDelete?.let {
                        DropdownMenuItem(text = { Text(stringResource(R.string.files_delete), color = Brand.Danger) }, onClick = { menu = false; it() })
                    }
                }
            }
        } else {
            Spacer(Modifier.width(12.dp))
        }
    }
    HorizontalDivider(Modifier.padding(start = FilesGap))
}

@Composable
private fun NameDialog(title: String, initial: String, onDismiss: () -> Unit, onDone: (String) -> Unit) {
    var name by remember { mutableStateOf(initial) }
    val ok = validFileName(name)
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            OutlinedTextField(
                value = name, onValueChange = { name = it }, singleLine = true,
                label = { Text(stringResource(R.string.files_name)) },
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                isError = name.isNotEmpty() && !ok,
            )
        },
        confirmButton = { TextButton(onClick = { onDone(name) }, enabled = ok) { Text(stringResource(R.string.done)) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text(stringResource(R.string.cancel)) } },
    )
}

/** The open file: a monospace editor with Kaydet, or (not text) a note and Farklı kaydet. */
@Composable
private fun FileEditor(opened: OpenedFile, saving: Boolean, canEdit: Boolean, modifier: Modifier, workspace: DeviceWorkspace) {
    val context = LocalContext.current
    val downloaded = stringResource(R.string.files_downloaded, opened.name)
    val downloadFailed = stringResource(R.string.files_download_failed, opened.name)
    val saveAs = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri ->
        val data = opened.base64 ?: return@rememberLauncherForActivityResult
        if (uri == null) return@rememberLauncherForActivityResult
        val ok = runCatching {
            val bytes = java.util.Base64.getDecoder().decode(data)
            context.contentResolver.openOutputStream(uri)?.use { it.write(bytes) } ?: error("no stream")
        }.isSuccess
        android.widget.Toast.makeText(
            context, if (ok) downloaded else downloadFailed,
            android.widget.Toast.LENGTH_SHORT,
        ).show()
    }
    Column(modifier.fillMaxSize().padding(horizontal = FilesGap, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(opened.name, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(
            listOfNotNull(opened.path, opened.size?.let { formatBytes(it) }).joinToString(" · "),
            style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace,
            color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis,
        )
        if (opened.text == null) {
            Text(stringResource(R.string.files_not_text), color = MaterialTheme.colorScheme.onSurfaceVariant)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(onClick = { workspace.filesBack() }) { Text(stringResource(R.string.files_close)) }
                Button(onClick = { saveAs.launch(opened.name) }) { Text(stringResource(R.string.files_download)) }
            }
        } else {
            OutlinedTextField(
                value = opened.draft, onValueChange = { workspace.editDraft(it) },
                readOnly = !canEdit,
                textStyle = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 13.sp),
                modifier = Modifier.fillMaxWidth().weight(1f),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                OutlinedButton(onClick = { workspace.filesBack() }) { Text(stringResource(R.string.files_close)) }
                if (canEdit) {
                    Button(onClick = { workspace.saveFile() }, enabled = opened.dirty && !saving) {
                        if (saving) CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                        else Text(stringResource(R.string.files_save))
                    }
                    if (opened.dirty) {
                        Text(stringResource(R.string.files_unsaved), style = MaterialTheme.typography.bodySmall, color = Brand.Warning)
                    }
                } else {
                    Text(stringResource(R.string.files_read_only), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
    }
}
