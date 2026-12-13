package app.wecommander.mobile

import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.os.Environment
import android.provider.Settings
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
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
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import java.io.File

/**
 * The newest APK through the system's DownloadManager (into this app's own
 * downloads folder, no storage permission), then the system installer. When
 * any step is not possible the APK's address opens in the browser instead.
 */
object ApkInstaller {
    data class Status(val state: Int, val done: Long, val total: Long)

    private fun manager(context: Context): DownloadManager? = context.getSystemService(DownloadManager::class.java)

    /** Starts the download; null when the system cannot. */
    fun enqueue(context: Context, asset: AppDownloadAsset): Long? = runCatching {
        if (!AppDownloads.isTrusted(asset.url)) return@runCatching null
        val name = AppDownloads.safeFileName(asset.name)
        context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)?.let { File(it, name).delete() }
        val request = DownloadManager.Request(asset.url.toUri())
            .setMimeType(AppDownloads.APK_MIME)
            .setTitle(name)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationInExternalFilesDir(context, Environment.DIRECTORY_DOWNLOADS, name)
        manager(context)?.enqueue(request)
    }.getOrNull()

    fun status(context: Context, id: Long): Status? = runCatching {
        manager(context)?.query(DownloadManager.Query().setFilterById(id))?.use { c ->
            if (!c.moveToFirst()) return@use null
            Status(
                c.getInt(c.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS)),
                c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR)),
                c.getLong(c.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES)),
            )
        }
    }.getOrNull()

    /** Android asks once whether this app may install apps ("Bilinmeyen uygulamaları yükle"). */
    fun canInstall(context: Context): Boolean = context.packageManager.canRequestPackageInstalls()

    fun openInstallPermission(context: Context) {
        runCatching {
            context.startActivity(
                Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, ("package:" + context.packageName).toUri())
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
        }
    }

    /** Opens the system installer for a finished download; false when it cannot. */
    fun install(context: Context, id: Long): Boolean = runCatching {
        val uri = manager(context)?.getUriForDownloadedFile(id) ?: return@runCatching false
        context.startActivity(
            Intent(Intent.ACTION_VIEW).setDataAndType(uri, AppDownloads.APK_MIME)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        true
    }.getOrDefault(false)
}

private fun openUrl(context: Context, url: String) {
    runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, url.toUri()).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
}

private fun shareLink(context: Context, subject: String, link: String, chooserTitle: String) {
    val send = Intent(Intent.ACTION_SEND).setType("text/plain")
        .putExtra(Intent.EXTRA_SUBJECT, subject)
        .putExtra(Intent.EXTRA_TEXT, link)
    runCatching { context.startActivity(Intent.createChooser(send, chooserTitle).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
}

@Composable
private fun platformTitle(platform: DownloadPlatform): String = stringResource(
    when (platform) {
        DownloadPlatform.Windows -> R.string.downloads_platform_windows
        DownloadPlatform.MacOS -> R.string.downloads_platform_macos
        DownloadPlatform.Linux -> R.string.downloads_platform_linux
        DownloadPlatform.Android -> R.string.downloads_platform_android
        DownloadPlatform.IOS -> R.string.downloads_platform_ios
    },
)

/** "Uygulamaları indir", opened from Ayarlar. */
@Composable
fun AppDownloadsScreen(server: String, modifier: Modifier) {
    var reload by remember { mutableIntStateOf(0) }
    var phase by remember { mutableStateOf<AppDownloadsPhase>(AppDownloadsPhase.Loading) }
    LaunchedEffect(server, reload) {
        phase = AppDownloadsPhase.Loading
        val info = withContext(Dispatchers.IO) { AppDownloads.fetch(server) }
        phase = AppDownloads.phase(info, DownloadPlatform.Android, BuildConfig.VERSION_NAME)
    }
    Column(
        modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(
            stringResource(R.string.downloads_help),
            style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        when (val p = phase) {
            AppDownloadsPhase.Loading -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                CircularProgressIndicator(Modifier.padding(4.dp))
                Text(stringResource(R.string.downloads_loading))
            }
            AppDownloadsPhase.Failed -> {
                Text(stringResource(R.string.downloads_failed), color = MaterialTheme.colorScheme.error)
                OutlinedButton(onClick = { reload++ }) { Text(stringResource(R.string.downloads_retry)) }
            }
            AppDownloadsPhase.Unavailable -> Text(stringResource(R.string.downloads_unavailable))
            is AppDownloadsPhase.Ready -> p.rows.forEach { row -> DownloadRowCard(row, server) }
        }
    }
}

@Composable
private fun DownloadRowCard(row: AppDownloadRow, server: String) {
    val context = LocalContext.current
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(platformTitle(row.platform), style = MaterialTheme.typography.titleSmall)
                if (row.isThisDevice) {
                    Text(
                        stringResource(R.string.downloads_this_device),
                        style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onPrimary,
                        modifier = Modifier
                            .background(MaterialTheme.colorScheme.primary, RoundedCornerShape(4.dp))
                            .padding(horizontal = 6.dp, vertical = 1.dp),
                    )
                }
            }
            val asset = row.asset
            if (asset != null) {
                Text(
                    listOf(asset.name, AppDownloads.sizeText(asset.size), row.releaseTag.orEmpty()).filter { it.isNotEmpty() }.joinToString(" · "),
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            row.version?.let { v ->
                Text(
                    when {
                        v.latest != null && v.upToDate != true -> stringResource(R.string.downloads_installed_latest, v.installed, v.latest)
                        v.upToDate == true -> stringResource(R.string.downloads_installed_current, v.installed)
                        else -> stringResource(R.string.downloads_installed, v.installed)
                    },
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            when {
                row.platform == DownloadPlatform.IOS -> Text(
                    stringResource(R.string.downloads_ios_note),
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                asset == null -> Text(
                    stringResource(R.string.downloads_not_published),
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                row.platform == DownloadPlatform.Android -> ApkControls(asset)
                else -> {
                    val title = platformTitle(row.platform)
                    val chooser = stringResource(R.string.downloads_share)
                    val subject = stringResource(R.string.downloads_share_subject, title)
                    val link = AppDownloads.shortLink(server, row.platform) ?: asset.url
                    Text(
                        stringResource(R.string.downloads_share_help),
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    OutlinedButton(onClick = { shareLink(context, subject, link, chooser) }) { Text(chooser) }
                }
            }
        }
    }
}

/** "İndir" for the APK: download with progress, then the system installer (an update of this app). */
@Composable
private fun ApkControls(asset: AppDownloadAsset) {
    val context = LocalContext.current
    var downloadId by rememberSaveable { mutableStateOf<Long?>(null) }
    var fraction by remember { mutableStateOf<Float?>(null) }
    var finished by rememberSaveable { mutableStateOf(false) }
    var failed by rememberSaveable { mutableStateOf(false) }
    var needsPermission by rememberSaveable { mutableStateOf(false) }
    val tryInstall: (Long) -> Unit = { id ->
        if (!ApkInstaller.canInstall(context)) {
            needsPermission = true
        } else {
            needsPermission = false
            if (!ApkInstaller.install(context, id)) openUrl(context, asset.url)
        }
    }
    LaunchedEffect(downloadId) {
        val id = downloadId ?: return@LaunchedEffect
        if (finished) return@LaunchedEffect
        while (true) {
            val status = withContext(Dispatchers.IO) { ApkInstaller.status(context, id) }
            when (status?.state) {
                DownloadManager.STATUS_SUCCESSFUL -> {
                    finished = true
                    tryInstall(id)
                    return@LaunchedEffect
                }
                DownloadManager.STATUS_FAILED, null -> {
                    failed = true
                    downloadId = null
                    return@LaunchedEffect
                }
                else -> fraction = AppDownloads.fraction(status.done, status.total)
            }
            delay(500)
        }
    }
    val id = downloadId
    Column(verticalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.padding(top = 4.dp)) {
        when {
            id != null && finished -> {
                if (needsPermission) {
                    Text(stringResource(R.string.downloads_install_permission), style = MaterialTheme.typography.bodySmall)
                    OutlinedButton(onClick = { ApkInstaller.openInstallPermission(context) }) { Text(stringResource(R.string.downloads_allow)) }
                }
                Button(onClick = { tryInstall(id) }) { Text(stringResource(R.string.downloads_install)) }
            }
            id != null -> {
                val f = fraction
                if (f == null) LinearProgressIndicator(Modifier.fillMaxWidth()) else LinearProgressIndicator(progress = { f }, modifier = Modifier.fillMaxWidth())
                Text(
                    stringResource(R.string.downloads_progress, ((f ?: 0f) * 100).toInt()),
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            else -> {
                if (failed) Text(stringResource(R.string.downloads_download_failed), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                Button(onClick = {
                    failed = false
                    finished = false
                    fraction = null
                    val started = ApkInstaller.enqueue(context, asset)
                    // No DownloadManager (or it refused): the browser downloads it.
                    if (started == null) openUrl(context, asset.url) else downloadId = started
                }) { Text(stringResource(R.string.downloads_download)) }
            }
        }
    }
}
