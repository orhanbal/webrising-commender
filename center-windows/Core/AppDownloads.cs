using System.Text.Json;
using System.Text.Json.Nodes;

namespace Wecommander.Center.Core;

// "Uygulamaları indir": every WECOMMANDER app lists the other apps' packages
// itself, so nobody has to go to the website. The list comes from the
// gateway's GET /api/public/downloads (verified GitHub release assets, no
// sign-in); the QR code for the phone from GET /api/public/download-qr/<p>.svg,
// which encodes the short <server>/download/<p> link. Same rules as the Mac
// and iPhone apps (center-macos CenterCore/AppDownloads.swift).

/// <summary>The platforms shown, in screen order. iOS has no downloadable build yet.</summary>
public enum DownloadPlatform { Windows, MacOS, Linux, Android, IOS }

/// <summary>One published package, as /api/public/downloads sends it under <c>assets</c>.</summary>
/// <param name="Size">Bytes; 0 when the server did not know it.</param>
public sealed record AppDownloadAsset(string Name, long Size, string Url, DownloadPlatform Platform);

/// <summary>The answer of GET /api/public/downloads.</summary>
public sealed record AppDownloadsInfo(bool Available, string ReleaseUrl, string? TagName, IReadOnlyList<AppDownloadAsset> Assets, int? MacosBuild)
{
    public AppDownloadAsset? Asset(DownloadPlatform platform) => Assets.FirstOrDefault(a => a.Platform == platform);
}

/// <summary>One line of the screen.</summary>
/// <param name="Asset">null: nothing to download for this platform (iOS, or not published).</param>
/// <param name="ReleaseTag">"ubuntu-preview-412" / "macos-preview-60"; null when not known.</param>
/// <param name="IsThisDevice">The app runs on this platform ("Bu cihaz").</param>
/// <param name="VersionLine">"Yüklü: 1.0.410 · En yeni: 1.0.412" on this device's row; "" otherwise.</param>
/// <param name="Note">A note instead of a button (iOS, or a package that is not published).</param>
public sealed record AppDownloadRow(DownloadPlatform Platform, string Title, AppDownloadAsset? Asset, string? ReleaseTag,
    bool IsThisDevice, string VersionLine, string? Note);

public enum AppDownloadsState { Loading, Failed, Unavailable, Ready }

public static class AppDownloads
{
    /// <summary>Every package is a GitHub release asset of the releases repository; the apps download nothing else.</summary>
    public const string TrustedPrefix = "https://github.com/" + AppUpdate.Repo + "/releases/download/";

    /// <summary>
    /// Where the releases were before the code repository was made private; the
    /// server lists them from there until then, so they stay trusted.
    /// </summary>
    public const string LegacyTrustedPrefix = "https://github.com/orhanbal/webrising-commender/releases/download/";

    public static readonly DownloadPlatform[] Order =
        [DownloadPlatform.Windows, DownloadPlatform.MacOS, DownloadPlatform.Linux, DownloadPlatform.Android, DownloadPlatform.IOS];

    // ---- parsing ----

    /// <summary>
    /// Reads /api/public/downloads; null when the answer is not that shape.
    /// Assets of an unknown platform, without a name or from anywhere but the
    /// repository's releases are left out.
    /// </summary>
    public static AppDownloadsInfo? Parse(string? json)
    {
        if (string.IsNullOrWhiteSpace(json)) return null;
        try { return Parse(JsonNode.Parse(json)); }
        catch (JsonException) { return null; }
    }

    public static AppDownloadsInfo? Parse(JsonNode? node)
    {
        if (node is not JsonObject o || o["available"] is not JsonValue av || av.GetValueKind() is not (JsonValueKind.True or JsonValueKind.False))
            return null;
        var available = av.GetValue<bool>();
        var assets = new List<AppDownloadAsset>();
        if (o["assets"] is JsonArray list)
        {
            foreach (var raw in list)
            {
                if (raw is not JsonObject a) continue;
                var name = Str(a["name"]);
                var url = Str(a["url"]);
                var platform = PlatformOf(Str(a["platform"]));
                if (string.IsNullOrEmpty(name) || url is null || !IsTrusted(url) || platform is null or DownloadPlatform.IOS) continue;
                if (assets.Any(x => x.Platform == platform)) continue;
                long size = 0;
                if (a["size"] is JsonValue sv && sv.GetValueKind() == JsonValueKind.Number)
                    size = sv.TryGetValue<long>(out var l) ? Math.Max(0, l) : sv.TryGetValue<double>(out var d) && double.IsFinite(d) ? Math.Max(0, (long)d) : 0;
                assets.Add(new AppDownloadAsset(name, size, url, platform.Value));
            }
        }
        var tag = Str(o["tagName"]);
        int? build = o["macosBuild"] is JsonValue bv && bv.GetValueKind() == JsonValueKind.Number && bv.TryGetValue<int>(out var b) && b > 0 ? b : null;
        return new AppDownloadsInfo(available && assets.Count > 0, Str(o["releaseUrl"]) ?? "", string.IsNullOrEmpty(tag) ? null : tag, assets, build);
    }

    private static string? Str(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : null;

    /// <summary>The server's platform name; null for one this app does not know.</summary>
    public static DownloadPlatform? PlatformOf(string? value) => value?.Trim().ToLowerInvariant() switch
    {
        "windows" => DownloadPlatform.Windows,
        "macos" => DownloadPlatform.MacOS,
        "linux" => DownloadPlatform.Linux,
        "android" => DownloadPlatform.Android,
        "ios" => DownloadPlatform.IOS,
        _ => null,
    };

    /// <summary>The name in the gateway's URLs (/download/&lt;name&gt;).</summary>
    public static string Slug(DownloadPlatform platform) => platform switch
    {
        DownloadPlatform.Windows => "windows",
        DownloadPlatform.MacOS => "macos",
        DownloadPlatform.Linux => "linux",
        DownloadPlatform.Android => "android",
        _ => "ios",
    };

    public static bool IsTrusted(string url) =>
        (url.StartsWith(TrustedPrefix, StringComparison.Ordinal) || url.StartsWith(LegacyTrustedPrefix, StringComparison.Ordinal))
        && !url.Contains("..", StringComparison.Ordinal)
        && Uri.TryCreate(url, UriKind.Absolute, out var u) && u.Scheme == Uri.UriSchemeHttps && u.Host == "github.com";

    // ---- texts ----

    public static string ScreenTitle => L.T("Uygulamaları indir");

    public static string Title(DownloadPlatform platform) => platform switch
    {
        DownloadPlatform.Windows => L.T("Windows — Yönetim Merkezi"),
        DownloadPlatform.MacOS => L.T("macOS — Yönetim Merkezi"),
        DownloadPlatform.Linux => L.T("Linux — ajan"),
        DownloadPlatform.Android => "Android",
        _ => "iPhone (iOS)",
    };

    /// <summary>"45,2 MB" (1 MB = 1 048 576 bytes); "" when not known.</summary>
    public static string SizeText(long bytes)
    {
        if (bytes <= 0) return "";
        var mb = Math.Max(bytes / 1048576.0, 0.1);
        return L.F("{0} MB", mb.ToString("0.0", L.Culture));
    }

    /// <summary>The release a platform's package comes from.</summary>
    public static string? ReleaseTag(DownloadPlatform platform, AppDownloadsInfo info) => platform switch
    {
        DownloadPlatform.MacOS => info.MacosBuild is { } b ? $"macos-preview-{b}" : null,
        DownloadPlatform.IOS => null,
        _ => info.TagName,
    };

    /// <summary>"Yüklü: 1.0.58 · En yeni: 1.0.60", "Yüklü: 1.0.60 (güncel)" or "Yüklü: 1.0.58".</summary>
    public static string VersionLine(string? installed, string? latest, bool? upToDate)
    {
        if (string.IsNullOrEmpty(installed)) return "";
        if (!string.IsNullOrEmpty(latest) && upToDate != true) return L.F("Yüklü: {0} · En yeni: {1}", installed, latest);
        if (upToDate == true) return L.F("Yüklü: {0} (güncel)", installed);
        return L.F("Yüklü: {0}", installed);
    }

    /// <summary>The iOS row: there is no package to download yet.</summary>
    public static string IosNote => L.T("App Store'a yakında; şimdilik Mac'te Xcode ile kurulur");

    /// <summary>The build N of "ubuntu-preview-N"; null for any other tag.</summary>
    public static int? PreviewBuild(string? tag)
    {
        const string prefix = "ubuntu-preview-";
        return tag is not null && tag.StartsWith(prefix, StringComparison.Ordinal) && int.TryParse(tag[prefix.Length..], out var n) && n > 0 ? n : null;
    }

    /// <summary>
    /// The rows in screen order. <paramref name="installedBuild"/> is this
    /// Windows app's build N (build.txt), compared with the ubuntu-preview-N
    /// release it updates from; null in a developer build.
    /// </summary>
    public static IReadOnlyList<AppDownloadRow> Rows(AppDownloadsInfo info, DownloadPlatform thisDevice, int? installedBuild)
    {
        return Order.Select(p =>
        {
            var asset = info.Asset(p);
            var line = "";
            if (p == thisDevice && installedBuild is { } installed)
            {
                var latest = p == DownloadPlatform.MacOS ? info.MacosBuild : PreviewBuild(info.TagName);
                bool? upToDate = latest is { } l ? installed >= l : null;
                line = VersionLine(AppVersion.Of(installed), AppVersion.Of(latest), upToDate);
            }
            var note = p == DownloadPlatform.IOS ? IosNote : asset is null ? L.T("Bu paket şu an yayımlanmış değil.") : null;
            return new AppDownloadRow(p, Title(p), asset, ReleaseTag(p, info), p == thisDevice, line, note);
        }).ToList();
    }

    /// <summary>The screen for an answer (null: it could not be read).</summary>
    public static AppDownloadsState State(AppDownloadsInfo? info) =>
        info is null ? AppDownloadsState.Failed : info.Available ? AppDownloadsState.Ready : AppDownloadsState.Unavailable;

    // ---- links ----

    /// <summary>The short link that always leads to the newest package: &lt;server&gt;/download/&lt;p&gt;.</summary>
    public static string? ShortLink(string server, DownloadPlatform platform) =>
        platform == DownloadPlatform.IOS ? null : server.Trim().TrimEnd('/') + "/download/" + Slug(platform);

    /// <summary>The QR code (SVG) of the short link.</summary>
    public static string? QrUrl(string server, DownloadPlatform platform) =>
        platform == DownloadPlatform.IOS ? null : server.Trim().TrimEnd('/') + "/api/public/download-qr/" + Slug(platform) + ".svg";

    /// <summary>Whether a QR answer looks like an SVG image (anything else is not drawn).</summary>
    public static bool LooksLikeSvg(ReadOnlySpan<byte> data)
    {
        var head = System.Text.Encoding.UTF8.GetString(data[..Math.Min(data.Length, 512)]).Trim().ToLowerInvariant();
        return head.StartsWith("<svg", StringComparison.Ordinal) || (head.StartsWith("<?xml", StringComparison.Ordinal) && head.Contains("<svg", StringComparison.Ordinal));
    }

    // ---- saving ----

    /// <summary>
    /// A safe file name for the Downloads folder: the last path part, no
    /// separators, reserved characters or leading dots; "WECOMMANDER-download"
    /// when nothing is left.
    /// </summary>
    public static string SafeFileName(string name)
    {
        var last = name.Replace('\\', '/').Split('/').LastOrDefault() ?? "";
        var chars = last.Select(c => c < 32 || "<>:\"/\\|?*".Contains(c) ? '_' : c).ToArray();
        var n = new string(chars).Trim().TrimStart('.').Trim().TrimEnd('.', ' ');
        return n.Length == 0 ? "WECOMMANDER-download" : n.Length > 200 ? n[..200] : n;
    }

    /// <summary>
    /// Where a download is saved: &lt;folder&gt;\&lt;name&gt;, or "&lt;stem&gt; (2).&lt;ext&gt;"
    /// and up when a file of that name is already there (nothing is overwritten).
    /// </summary>
    public static string Destination(string folder, string name, Func<string, bool> exists)
    {
        var safe = SafeFileName(name);
        var first = Path.Combine(folder, safe);
        if (!exists(first)) return first;
        var ext = Path.GetExtension(safe);
        var stem = Path.GetFileNameWithoutExtension(safe);
        for (var i = 2; i <= 999; i++)
        {
            var candidate = Path.Combine(folder, $"{stem} ({i}){ext}");
            if (!exists(candidate)) return candidate;
        }
        return Path.Combine(folder, Guid.NewGuid().ToString("N") + "-" + safe);
    }

    /// <summary>"İndiriliyor… %42".</summary>
    public static string ProgressText(double fraction)
    {
        var f = double.IsFinite(fraction) ? Math.Clamp(fraction, 0, 1) : 0;
        return L.F("İndiriliyor… %{0}", (int)Math.Floor(f * 100));
    }

    // ---- network ----

    /// <summary>GET /api/public/downloads (no sign-in); null when it cannot be read or is not that shape.</summary>
    public static async Task<AppDownloadsInfo?> FetchAsync(HttpClient http, string server, CancellationToken ct = default)
    {
        try
        {
            using var response = await http.GetAsync(server.Trim().TrimEnd('/') + "/api/public/downloads", ct).ConfigureAwait(false);
            if (!response.IsSuccessStatusCode) return null;
            return Parse(await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false));
        }
        catch (HttpRequestException) { return null; }
        catch (TaskCanceledException) when (!ct.IsCancellationRequested) { return null; }
    }

    /// <summary>
    /// Downloads <paramref name="asset"/> into <paramref name="folder"/> (a
    /// ".part" file renamed when complete) and returns the saved path.
    /// <paramref name="progress"/> gets 0–1, or null while the size is unknown.
    /// Only the repository's release assets are fetched.
    /// </summary>
    public static async Task<string> DownloadAsync(HttpClient http, AppDownloadAsset asset, string folder,
        IProgress<double?>? progress = null, CancellationToken ct = default)
    {
        if (!IsTrusted(asset.Url)) throw new InvalidOperationException(L.T("Bu indirme bağlantısına güvenilmiyor."));
        Directory.CreateDirectory(folder);
        var destination = Destination(folder, asset.Name, p => File.Exists(p) || File.Exists(p + ".part"));
        var part = destination + ".part";
        try
        {
            using (var response = await http.GetAsync(asset.Url, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false))
            {
                response.EnsureSuccessStatusCode();
                long? total = response.Content.Headers.ContentLength is { } length && length > 0 ? length : asset.Size > 0 ? asset.Size : null;
                await using var body = await response.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
                await using var file = File.Create(part);
                var buffer = new byte[81920];
                long done = 0;
                var shown = -1;
                int read;
                progress?.Report(total is null ? null : 0);
                while ((read = await body.ReadAsync(buffer, ct).ConfigureAwait(false)) > 0)
                {
                    await file.WriteAsync(buffer.AsMemory(0, read), ct).ConfigureAwait(false);
                    done += read;
                    if (total is not { } size) continue;
                    var percent = (int)Math.Min(100, done * 100 / size);
                    if (percent == shown) continue;
                    shown = percent;
                    progress?.Report(percent / 100.0);
                }
            }
            File.Move(part, destination);
            progress?.Report(1);
            return destination;
        }
        catch
        {
            try { File.Delete(part); } catch (Exception) { }
            throw;
        }
    }
}
