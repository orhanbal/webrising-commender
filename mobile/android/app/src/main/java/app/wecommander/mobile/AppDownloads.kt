package app.wecommander.mobile

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.util.Locale

// "Uygulamaları indir": every WECOMMANDER app lists the other apps' packages
// itself, so nobody has to go to the website. The list comes from the
// gateway's GET /api/public/downloads (verified GitHub release assets, no
// sign-in). Same rules as the Windows, Mac and iPhone apps.

/** The platforms shown, in screen order. iOS has no downloadable build yet. */
enum class DownloadPlatform(val slug: String) {
    Windows("windows"), MacOS("macos"), Linux("linux"), Android("android"), IOS("ios");

    val desktop: Boolean get() = this == Windows || this == MacOS || this == Linux
}

/** One published package, as /api/public/downloads sends it under `assets`. [size] is 0 when not known. */
data class AppDownloadAsset(val name: String, val size: Long, val url: String, val platform: DownloadPlatform)

/** The answer of GET /api/public/downloads. */
data class AppDownloadsInfo(
    val available: Boolean,
    val releaseUrl: String = "",
    /** The release of the Windows app, the Linux agent and the Android app (ubuntu-preview-N). */
    val tagName: String? = null,
    val assets: List<AppDownloadAsset> = emptyList(),
    /** The newest macos-preview-N build. */
    val macosBuild: Int? = null,
) {
    fun asset(platform: DownloadPlatform): AppDownloadAsset? = assets.firstOrNull { it.platform == platform }
}

/** This device's installed version against the newest release, for "Yüklü: … · En yeni: …". */
data class InstalledVersion(val installed: String, val latest: String?, val upToDate: Boolean?)

/** One line of the screen. */
data class AppDownloadRow(
    val platform: DownloadPlatform,
    /** null: nothing to download (iOS, or not published). */
    val asset: AppDownloadAsset?,
    /** "ubuntu-preview-412" / "macos-preview-60"; null when not known. */
    val releaseTag: String?,
    /** The app runs on this platform ("Bu cihaz"). */
    val isThisDevice: Boolean,
    val version: InstalledVersion?,
)

sealed interface AppDownloadsPhase {
    data object Loading : AppDownloadsPhase
    data object Failed : AppDownloadsPhase
    data object Unavailable : AppDownloadsPhase
    data class Ready(val rows: List<AppDownloadRow>) : AppDownloadsPhase
}

object AppDownloads {
    /** Every package is a GitHub release asset of the releases repository; the app downloads nothing else. */
    const val TRUSTED_PREFIX = "https://github.com/orhanbal/wecommander-releases/releases/download/"
    /** Where the releases were before the code repository was made private; the server lists them from there until then. */
    const val LEGACY_TRUSTED_PREFIX = "https://github.com/orhanbal/webrising-commender/releases/download/"
    const val APK_MIME = "application/vnd.android.package-archive"

    /**
     * Reads /api/public/downloads; null when the answer is not that shape.
     * Assets of an unknown platform, without a name or from anywhere but the
     * repository's releases are left out.
     */
    fun parse(o: JSONObject?): AppDownloadsInfo? {
        if (o == null || !o.has("available")) return null
        val available = o.opt("available") as? Boolean ?: return null
        val assets = mutableListOf<AppDownloadAsset>()
        val list = o.optJSONArray("assets")
        if (list != null) {
            for (i in 0 until list.length()) {
                val a = list.optJSONObject(i) ?: continue
                val name = (a.opt("name") as? String)?.takeIf { it.isNotEmpty() } ?: continue
                val url = (a.opt("url") as? String)?.takeIf(::isTrusted) ?: continue
                val platform = platformOf(a.opt("platform") as? String) ?: continue
                if (platform == DownloadPlatform.IOS || assets.any { it.platform == platform }) continue
                val size = (a.opt("size") as? Number)?.toLong()?.coerceAtLeast(0) ?: 0
                assets += AppDownloadAsset(name, size, url, platform)
            }
        }
        val tag = (o.opt("tagName") as? String)?.takeIf { it.isNotEmpty() }
        val build = (o.opt("macosBuild") as? Number)?.toInt()?.takeIf { it > 0 }
        return AppDownloadsInfo(available && assets.isNotEmpty(), o.opt("releaseUrl") as? String ?: "", tag, assets, build)
    }

    fun parse(text: String?): AppDownloadsInfo? =
        if (text.isNullOrBlank()) null else runCatching { JSONObject(text) }.getOrNull()?.let(::parse)

    /** The server's platform name; null for one this app does not know. */
    fun platformOf(value: String?): DownloadPlatform? =
        DownloadPlatform.entries.firstOrNull { it.slug == value?.trim()?.lowercase(Locale.ROOT) }

    fun isTrusted(url: String): Boolean {
        if (!(url.startsWith(TRUSTED_PREFIX) || url.startsWith(LEGACY_TRUSTED_PREFIX)) || url.contains("..")) return false
        val uri = runCatching { URI(url) }.getOrNull() ?: return false
        return uri.scheme == "https" && uri.host == "github.com"
    }

    /** "45.2 MB" (1 MB = 1 048 576 bytes, as the other apps count it); "" when not known. */
    fun sizeText(bytes: Long, locale: Locale = Locale.getDefault()): String {
        if (bytes <= 0) return ""
        val mb = maxOf(bytes / 1_048_576.0, 0.1)
        return String.format(locale, "%.1f MB", mb)
    }

    /** The release a platform's package comes from. */
    fun releaseTag(platform: DownloadPlatform, info: AppDownloadsInfo): String? = when (platform) {
        DownloadPlatform.MacOS -> info.macosBuild?.let { "macos-preview-$it" }
        DownloadPlatform.IOS -> null
        else -> info.tagName
    }

    /** N of "ubuntu-preview-N"; null for any other tag. */
    fun previewBuild(tag: String?): Int? =
        tag?.removePrefix("ubuntu-preview-")?.takeIf { it != tag }?.toIntOrNull()?.takeIf { it > 0 }

    /** N of this app's "1.0.N" (CI numbers the APK like its release); null for a developer build. */
    fun versionBuild(version: String?): Int? =
        version?.trim()?.split('.')?.takeIf { it.size == 3 }?.lastOrNull()?.toIntOrNull()?.takeIf { it > 0 }

    /** The rows in screen order; [installedVersion] is this app's version name ("1.0.412"). */
    fun rows(info: AppDownloadsInfo, thisDevice: DownloadPlatform, installedVersion: String?): List<AppDownloadRow> =
        DownloadPlatform.entries.map { p ->
            val version = if (p == thisDevice && !installedVersion.isNullOrBlank()) {
                val installed = versionBuild(installedVersion)
                val latest = if (p == DownloadPlatform.MacOS) info.macosBuild else previewBuild(info.tagName)
                val upToDate = if (installed != null && latest != null) installed >= latest else null
                InstalledVersion(installedVersion, latest?.let { "1.0.$it" }, upToDate)
            } else {
                null
            }
            AppDownloadRow(p, info.asset(p), releaseTag(p, info), p == thisDevice, version)
        }

    /** The screen for an answer (null: it could not be read). */
    fun phase(info: AppDownloadsInfo?, thisDevice: DownloadPlatform, installedVersion: String?): AppDownloadsPhase = when {
        info == null -> AppDownloadsPhase.Failed
        !info.available -> AppDownloadsPhase.Unavailable
        else -> AppDownloadsPhase.Ready(rows(info, thisDevice, installedVersion))
    }

    /** The short link that always leads to the newest package: <server>/download/<p>. */
    fun shortLink(server: String, platform: DownloadPlatform): String? =
        if (platform == DownloadPlatform.IOS) null else server.trim().trimEnd('/') + "/download/" + platform.slug

    /** A safe file name: the last path part, no separators or leading dots. */
    fun safeFileName(name: String): String {
        val last = name.replace('\\', '/').substringAfterLast('/')
        val cleaned = last.map { if (it.code < 32 || it in "<>:\"/\\|?*") '_' else it }.joinToString("")
            .trim().trimStart('.').trim()
        return if (cleaned.isEmpty()) "WECOMMANDER-download" else cleaned.take(200)
    }

    /** 0–1 of a download, or null while its size is unknown. */
    fun fraction(done: Long, total: Long): Float? =
        if (total <= 0) null else (done.toDouble() / total).coerceIn(0.0, 1.0).toFloat()

    /** GET /api/public/downloads (no sign-in), blocking; null when it cannot be read. Call off the main thread. */
    fun fetch(server: String): AppDownloadsInfo? = runCatching {
        val connection = URL(server.trim().trimEnd('/') + "/api/public/downloads").openConnection() as HttpURLConnection
        try {
            connection.connectTimeout = 15_000
            connection.readTimeout = 20_000
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("User-Agent", "wecommander-mobile/${BuildConfig.VERSION_NAME}")
            if (connection.responseCode !in 200..299) return@runCatching null
            parse(connection.inputStream.bufferedReader().use { it.readText() })
        } finally {
            connection.disconnect()
        }
    }.getOrNull()
}
