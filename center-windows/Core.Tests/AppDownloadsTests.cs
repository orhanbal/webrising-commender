using System.Net;
using System.Text;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

/// <summary>"Uygulamaları indir": the published packages, read from /api/public/downloads.</summary>
public class AppDownloadsTests
{
    private const string Base = "https://github.com/orhanbal/webrising-commender/releases/download/";

    private static readonly string Sample = $$"""
    {"available":true,"releaseUrl":"https://github.com/orhanbal/webrising-commender/releases/tag/ubuntu-preview-412",
     "tagName":"ubuntu-preview-412","macosBuild":60,
     "assets":[
      {"name":"WECOMMANDER-Center-windows-x64.zip","size":47395635,"url":"{{Base}}ubuntu-preview-412/WECOMMANDER-Center-windows-x64.zip","platform":"windows"},
      {"name":"WECOMMANDER-Center-macos.zip","size":31457280,"url":"{{Base}}macos-preview-60/WECOMMANDER-Center-macos.zip","platform":"macos"},
      {"name":"wecommander-agent_0.1.412_amd64.deb","size":9000000,"url":"{{Base}}ubuntu-preview-412/wecommander-agent_0.1.412_amd64.deb","platform":"linux"},
      {"name":"WECOMMANDER-android.apk","size":12582912,"url":"{{Base}}ubuntu-preview-412/WECOMMANDER-android.apk","platform":"android"},
      {"name":"evil.exe","size":1,"url":"https://evil.example.com/evil.exe","platform":"windows"},
      {"name":"x.ipa","size":1,"url":"{{Base}}t/x.ipa","platform":"ios"},
      {"name":"x.bin","size":1,"url":"{{Base}}t/x.bin","platform":"beos"}
     ]}
    """;

    [Fact]
    public void ParsesTheCatalogAndDropsUntrustedOrUnknownAssets()
    {
        var info = AppDownloads.Parse(Sample)!;
        Assert.True(info.Available);
        Assert.Equal("ubuntu-preview-412", info.TagName);
        Assert.Equal(60, info.MacosBuild);
        Assert.Equal([DownloadPlatform.Windows, DownloadPlatform.MacOS, DownloadPlatform.Linux, DownloadPlatform.Android],
            info.Assets.Select(a => a.Platform).ToArray());
        Assert.Equal(47395635, info.Asset(DownloadPlatform.Windows)!.Size);
        Assert.Null(info.Asset(DownloadPlatform.IOS));
    }

    [Fact]
    public void BadAnswersAreNotACatalog()
    {
        Assert.Null(AppDownloads.Parse(""));
        Assert.Null(AppDownloads.Parse("not json"));
        Assert.Null(AppDownloads.Parse("[]"));
        Assert.Null(AppDownloads.Parse("""{"assets":[]}"""));
        Assert.Null(AppDownloads.Parse("""{"available":"yes"}"""));
        var none = AppDownloads.Parse("""{"available":false,"releaseUrl":"x","tagName":null,"assets":[]}""")!;
        Assert.False(none.Available);
        Assert.Equal(AppDownloadsState.Unavailable, AppDownloads.State(none));
        // "available" without any usable asset is not available either.
        Assert.False(AppDownloads.Parse("""{"available":true,"assets":[{"name":"a","url":"https://evil.example.com/a","platform":"android"}]}""")!.Available);
        Assert.Equal(AppDownloadsState.Failed, AppDownloads.State(null));
        Assert.Equal(AppDownloadsState.Ready, AppDownloads.State(AppDownloads.Parse(Sample)));
    }

    [Fact]
    public void MapsPlatformNames()
    {
        Assert.Equal(DownloadPlatform.Windows, AppDownloads.PlatformOf("windows"));
        Assert.Equal(DownloadPlatform.MacOS, AppDownloads.PlatformOf("MacOS"));
        Assert.Equal(DownloadPlatform.Linux, AppDownloads.PlatformOf("linux"));
        Assert.Equal(DownloadPlatform.Android, AppDownloads.PlatformOf("android"));
        Assert.Equal(DownloadPlatform.IOS, AppDownloads.PlatformOf("ios"));
        Assert.Null(AppDownloads.PlatformOf("beos"));
        Assert.Null(AppDownloads.PlatformOf(null));
        foreach (var p in AppDownloads.Order) Assert.Equal(p, AppDownloads.PlatformOf(AppDownloads.Slug(p)));
    }

    [Fact]
    public void FormatsSizes()
    {
        // Turkish (the tests' language) writes a decimal comma.
        Assert.Equal("", AppDownloads.SizeText(0));
        Assert.Equal("45,2 MB", AppDownloads.SizeText(47395635));
        Assert.Equal("0,1 MB", AppDownloads.SizeText(1));
        Assert.Equal("12,0 MB", AppDownloads.SizeText(12582912));
    }

    [Fact]
    public void RowsMarkThisDeviceAndCompareTheVersion()
    {
        var info = AppDownloads.Parse(Sample)!;
        var rows = AppDownloads.Rows(info, DownloadPlatform.Windows, 410);
        Assert.Equal(AppDownloads.Order, rows.Select(r => r.Platform).ToArray());
        var windows = rows[0];
        Assert.True(windows.IsThisDevice);
        Assert.Equal("ubuntu-preview-412", windows.ReleaseTag);
        Assert.Equal("Yüklü: 1.0.410 · En yeni: 1.0.412", windows.VersionLine);
        Assert.Equal("Yüklü: 1.0.412 (güncel)", AppDownloads.Rows(info, DownloadPlatform.Windows, 412)[0].VersionLine);
        Assert.Equal("", AppDownloads.Rows(info, DownloadPlatform.Windows, null)[0].VersionLine);
        Assert.Equal("macos-preview-60", rows[1].ReleaseTag);
        Assert.False(rows[1].IsThisDevice);
        Assert.Equal("", rows[1].VersionLine);
        var ios = rows[4];
        Assert.Null(ios.Asset);
        Assert.Equal(AppDownloads.IosNote, ios.Note);
        Assert.Null(rows[3].Note);
        // A platform that is not published gets a note instead of a button.
        var partial = AppDownloads.Parse($$"""{"available":true,"tagName":"ubuntu-preview-5","assets":[{"name":"a.apk","size":1,"url":"{{Base}}ubuntu-preview-5/a.apk","platform":"android"}]}""")!;
        var macRow = AppDownloads.Rows(partial, DownloadPlatform.Windows, 5)[1];
        Assert.Null(macRow.Asset);
        Assert.NotNull(macRow.Note);
        Assert.Null(macRow.ReleaseTag);
    }

    [Fact]
    public void BuildsShortLinksAndQrAddresses()
    {
        Assert.Equal("https://wecommander.app/download/android", AppDownloads.ShortLink("https://wecommander.app/", DownloadPlatform.Android));
        Assert.Equal("https://wecommander.app/api/public/download-qr/android.svg", AppDownloads.QrUrl(" https://wecommander.app// ", DownloadPlatform.Android));
        Assert.Null(AppDownloads.ShortLink("https://wecommander.app", DownloadPlatform.IOS));
        Assert.True(AppDownloads.LooksLikeSvg(Encoding.UTF8.GetBytes("<?xml version=\"1.0\"?>\n<svg xmlns=\"http://www.w3.org/2000/svg\"/>")));
        Assert.False(AppDownloads.LooksLikeSvg(Encoding.UTF8.GetBytes("{\"error\":\"x\"}")));
        Assert.Equal(412, AppDownloads.PreviewBuild("ubuntu-preview-412"));
        Assert.Null(AppDownloads.PreviewBuild("macos-preview-60"));
    }

    [Fact]
    public void TrustsOnlyTheRepositoryReleases()
    {
        Assert.True(AppDownloads.IsTrusted(Base + "ubuntu-preview-1/WECOMMANDER-android.apk"));
        Assert.True(AppDownloads.IsTrusted("https://github.com/orhanbal/wecommander-releases/releases/download/ubuntu-preview-1/WECOMMANDER-android.apk"));
        Assert.False(AppDownloads.IsTrusted("https://github.com/someone/else/releases/download/x/a.apk"));
        Assert.False(AppDownloads.IsTrusted(Base + "../../../evil/a.apk"));
        Assert.False(AppDownloads.IsTrusted("http://github.com/orhanbal/webrising-commender/releases/download/x/a.apk"));
    }

    [Fact]
    public void PicksASafeFreeFileName()
    {
        Assert.Equal("a.zip", AppDownloads.SafeFileName("a.zip"));
        Assert.Equal("evil.exe", AppDownloads.SafeFileName("..\\..\\evil.exe"));
        Assert.Equal("passwd", AppDownloads.SafeFileName("/etc/passwd"));
        Assert.Equal("hidden", AppDownloads.SafeFileName(".hidden"));
        Assert.Equal("a_b.zip", AppDownloads.SafeFileName("a:b.zip"));
        Assert.Equal("WECOMMANDER-download", AppDownloads.SafeFileName("..."));
        var folder = Path.Combine("C", "Downloads");
        var taken = new HashSet<string> { Path.Combine(folder, "a.zip"), Path.Combine(folder, "a (2).zip") };
        Assert.Equal(Path.Combine(folder, "a (3).zip"), AppDownloads.Destination(folder, "a.zip", taken.Contains));
        Assert.Equal(Path.Combine(folder, "b.apk"), AppDownloads.Destination(folder, "b.apk", taken.Contains));
    }

    [Fact]
    public void ProgressText()
    {
        Assert.Equal("İndiriliyor… %42", AppDownloads.ProgressText(0.428));
        Assert.Equal("İndiriliyor… %100", AppDownloads.ProgressText(3));
        Assert.Equal("İndiriliyor… %0", AppDownloads.ProgressText(double.NaN));
    }

    private sealed class Handler(Func<HttpRequestMessage, HttpResponseMessage> answer) : HttpMessageHandler
    {
        public List<string> Urls { get; } = [];
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Urls.Add(request.RequestUri!.ToString());
            return Task.FromResult(answer(request));
        }
    }

    [Fact]
    public async Task FetchesTheCatalogWithoutSignIn()
    {
        var handler = new Handler(_ => new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(Sample) });
        var info = await AppDownloads.FetchAsync(new HttpClient(handler), "https://wecommander.app/");
        Assert.NotNull(info);
        Assert.Equal(["https://wecommander.app/api/public/downloads"], handler.Urls);
        var failing = new Handler(_ => new HttpResponseMessage(HttpStatusCode.BadGateway));
        Assert.Null(await AppDownloads.FetchAsync(new HttpClient(failing), "https://wecommander.app"));
    }

    [Fact]
    public async Task DownloadsIntoTheFolderWithProgressAndNeverOverwrites()
    {
        var payload = new byte[300_000];
        new Random(1).NextBytes(payload);
        var handler = new Handler(_ => new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(payload) });
        var folder = Path.Combine(Path.GetTempPath(), "wc-dl-" + Guid.NewGuid().ToString("N"));
        try
        {
            var asset = new AppDownloadAsset("WECOMMANDER-android.apk", payload.Length, Base + "ubuntu-preview-1/WECOMMANDER-android.apk", DownloadPlatform.Android);
            var seen = new List<double?>();
            var progress = new SyncProgress(seen.Add);
            var first = await AppDownloads.DownloadAsync(new HttpClient(handler), asset, folder, progress);
            Assert.Equal(Path.Combine(folder, "WECOMMANDER-android.apk"), first);
            Assert.Equal(payload, await File.ReadAllBytesAsync(first));
            Assert.Equal(1.0, seen[^1]);
            Assert.True(seen.Count > 2);
            var second = await AppDownloads.DownloadAsync(new HttpClient(handler), asset, folder);
            Assert.Equal(Path.Combine(folder, "WECOMMANDER-android (2).apk"), second);
            Assert.Empty(Directory.GetFiles(folder, "*.part"));

            var untrusted = asset with { Url = "https://evil.example.com/a.apk" };
            await Assert.ThrowsAsync<InvalidOperationException>(() => AppDownloads.DownloadAsync(new HttpClient(handler), untrusted, folder));
            var broken = new Handler(_ => new HttpResponseMessage(HttpStatusCode.NotFound));
            await Assert.ThrowsAsync<HttpRequestException>(() => AppDownloads.DownloadAsync(new HttpClient(broken), asset, folder));
            Assert.Empty(Directory.GetFiles(folder, "*.part"));
        }
        finally { try { Directory.Delete(folder, true); } catch (Exception) { } }
    }

    private sealed class SyncProgress(Action<double?> report) : IProgress<double?>
    {
        public void Report(double? value) => report(value);
    }
}
