package app.wecommander.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Locale

/** "Uygulamaları indir": the published packages, read from /api/public/downloads. */
class AppDownloadsTest {
    private val base = "https://github.com/orhanbal/webrising-commender/releases/download/"
    private val sample = """
        {"available":true,"releaseUrl":"https://github.com/orhanbal/webrising-commender/releases/tag/ubuntu-preview-412",
         "tagName":"ubuntu-preview-412","macosBuild":60,
         "assets":[
          {"name":"WECOMMANDER-Center-windows-x64.zip","size":47395635,"url":"${base}ubuntu-preview-412/WECOMMANDER-Center-windows-x64.zip","platform":"windows"},
          {"name":"WECOMMANDER-Center-macos.zip","size":31457280,"url":"${base}macos-preview-60/WECOMMANDER-Center-macos.zip","platform":"macos"},
          {"name":"wecommander-agent_0.1.412_amd64.deb","size":9000000,"url":"${base}ubuntu-preview-412/wecommander-agent_0.1.412_amd64.deb","platform":"linux"},
          {"name":"WECOMMANDER-android.apk","size":12582912,"url":"${base}ubuntu-preview-412/WECOMMANDER-android.apk","platform":"android"},
          {"name":"evil.apk","size":1,"url":"https://evil.example.com/evil.apk","platform":"android"},
          {"name":"x.ipa","size":1,"url":"${base}t/x.ipa","platform":"ios"},
          {"name":"x.bin","size":1,"url":"${base}t/x.bin","platform":"beos"}
         ]}
    """.trimIndent()

    @Test
    fun parsesTheCatalogAndDropsUntrustedOrUnknownAssets() {
        val info = AppDownloads.parse(sample)!!
        assertTrue(info.available)
        assertEquals("ubuntu-preview-412", info.tagName)
        assertEquals(60, info.macosBuild)
        assertEquals(
            listOf(DownloadPlatform.Windows, DownloadPlatform.MacOS, DownloadPlatform.Linux, DownloadPlatform.Android),
            info.assets.map { it.platform },
        )
        assertEquals("${base}ubuntu-preview-412/WECOMMANDER-android.apk", info.asset(DownloadPlatform.Android)!!.url)
        assertEquals(47395635L, info.asset(DownloadPlatform.Windows)!!.size)
        assertNull(info.asset(DownloadPlatform.IOS))
    }

    @Test
    fun badAnswersAreNotACatalog() {
        assertNull(AppDownloads.parse(""))
        assertNull(AppDownloads.parse("not json"))
        assertNull(AppDownloads.parse("""{"assets":[]}"""))
        assertNull(AppDownloads.parse("""{"available":"yes"}"""))
        val none = AppDownloads.parse("""{"available":false,"releaseUrl":"x","tagName":null,"assets":[]}""")!!
        assertFalse(none.available)
        assertNull(none.tagName)
        assertEquals(AppDownloadsPhase.Unavailable, AppDownloads.phase(none, DownloadPlatform.Android, "1.0.1"))
        assertEquals(AppDownloadsPhase.Failed, AppDownloads.phase(null, DownloadPlatform.Android, "1.0.1"))
        // "available" without any usable asset is not available either.
        assertFalse(AppDownloads.parse("""{"available":true,"assets":[{"name":"a","url":"https://evil.example.com/a","platform":"android"}]}""")!!.available)
    }

    @Test
    fun mapsPlatformNames() {
        assertEquals(DownloadPlatform.Windows, AppDownloads.platformOf("windows"))
        assertEquals(DownloadPlatform.MacOS, AppDownloads.platformOf("MacOS"))
        assertEquals(DownloadPlatform.Linux, AppDownloads.platformOf("linux"))
        assertEquals(DownloadPlatform.Android, AppDownloads.platformOf(" android "))
        assertEquals(DownloadPlatform.IOS, AppDownloads.platformOf("ios"))
        assertNull(AppDownloads.platformOf("beos"))
        assertNull(AppDownloads.platformOf(null))
        assertTrue(DownloadPlatform.Windows.desktop && DownloadPlatform.Linux.desktop)
        assertFalse(DownloadPlatform.Android.desktop || DownloadPlatform.IOS.desktop)
    }

    @Test
    fun formatsSizes() {
        assertEquals("", AppDownloads.sizeText(0, Locale.US))
        assertEquals("45.2 MB", AppDownloads.sizeText(47395635, Locale.US))
        assertEquals("45,2 MB", AppDownloads.sizeText(47395635, Locale.forLanguageTag("tr-TR")))
        assertEquals("0.1 MB", AppDownloads.sizeText(1, Locale.US))
        assertEquals("12.0 MB", AppDownloads.sizeText(12582912, Locale.US))
    }

    @Test
    fun rowsMarkThisDeviceAndCompareTheVersion() {
        val info = AppDownloads.parse(sample)!!
        val rows = AppDownloads.rows(info, DownloadPlatform.Android, "1.0.410")
        assertEquals(DownloadPlatform.entries.toList(), rows.map { it.platform })
        val android = rows[3]
        assertTrue(android.isThisDevice)
        assertEquals(InstalledVersion("1.0.410", "1.0.412", false), android.version)
        assertEquals(InstalledVersion("1.0.412", "1.0.412", true), AppDownloads.rows(info, DownloadPlatform.Android, "1.0.412")[3].version)
        assertEquals(InstalledVersion("0.1.0", "1.0.412", null), AppDownloads.rows(info, DownloadPlatform.Android, "0.1.0")[3].version)
        assertNull(rows[0].version)
        assertFalse(rows[0].isThisDevice)
        assertEquals("macos-preview-60", rows[1].releaseTag)
        assertEquals("ubuntu-preview-412", rows[2].releaseTag)
        assertNull(rows[4].asset)
        assertNull(rows[4].releaseTag)
        val ready = AppDownloads.phase(info, DownloadPlatform.Android, "1.0.410")
        assertTrue(ready is AppDownloadsPhase.Ready && ready.rows.size == 5)
    }

    @Test
    fun versionNumbers() {
        assertEquals(412, AppDownloads.previewBuild("ubuntu-preview-412"))
        assertNull(AppDownloads.previewBuild("macos-preview-60"))
        assertNull(AppDownloads.previewBuild(null))
        assertEquals(412, AppDownloads.versionBuild("1.0.412"))
        assertNull(AppDownloads.versionBuild("dev"))
        assertNull(AppDownloads.versionBuild(null))
    }

    @Test
    fun linksAndFileNames() {
        assertEquals("https://wecommander.app/download/windows", AppDownloads.shortLink("https://wecommander.app/", DownloadPlatform.Windows))
        assertNull(AppDownloads.shortLink("https://wecommander.app", DownloadPlatform.IOS))
        assertTrue(AppDownloads.isTrusted("${base}ubuntu-preview-1/WECOMMANDER-android.apk"))
        assertTrue(AppDownloads.isTrusted("https://github.com/orhanbal/wecommander-releases/releases/download/ubuntu-preview-1/WECOMMANDER-android.apk"))
        assertFalse(AppDownloads.isTrusted("https://github.com/someone/else/releases/download/x/a.apk"))
        assertFalse(AppDownloads.isTrusted("${base}../../evil/a.apk"))
        assertEquals("evil.apk", AppDownloads.safeFileName("../../evil.apk"))
        assertEquals("hidden", AppDownloads.safeFileName(".hidden"))
        assertEquals("WECOMMANDER-download", AppDownloads.safeFileName("..."))
        assertEquals("a_b.apk", AppDownloads.safeFileName("a:b.apk"))
    }

    @Test
    fun downloadFraction() {
        assertNull(AppDownloads.fraction(10, -1))
        assertNull(AppDownloads.fraction(10, 0))
        assertEquals(0.5f, AppDownloads.fraction(50, 100)!!, 0.0001f)
        assertEquals(1f, AppDownloads.fraction(150, 100)!!, 0.0001f)
        assertNotNull(AppDownloads.fraction(0, 100))
    }
}
