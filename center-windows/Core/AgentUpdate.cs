using System.Text.Json;
using System.Text.RegularExpressions;

namespace Wecommander.Center.Core;

/// <summary>
/// Is a newer agent published? The "Ajanı güncelle" installer picks the newest
/// platform preview release (ubuntu-preview-N with the Windows setup), and the
/// agent it installs reports version 1.0.N (0.1.N before v1.0), so only N is compared.
/// </summary>
public static partial class AgentUpdate
{
    public const string ReleasesUrl = "https://api.github.com/repos/" + AppUpdate.Repo + "/releases?per_page=30";
    public const string WindowsAsset = "WECOMMANDER-Setup-windows-x64.exe";

    [GeneratedRegex(@"^ubuntu-preview-(\d+)$")]
    private static partial Regex PreviewTag();

    [GeneratedRegex(@"^\d+\.\d+\.(\d+)")]
    private static partial Regex VersionBuild();

    /// <summary>Newest build number with a Windows setup, or null.</summary>
    public static int? LatestWindowsBuild(string releasesJson)
    {
        try
        {
            using var doc = JsonDocument.Parse(releasesJson);
            if (doc.RootElement.ValueKind != JsonValueKind.Array) return null;
            int? best = null;
            foreach (var release in doc.RootElement.EnumerateArray())
            {
                if (release.TryGetProperty("draft", out var draft) && draft.ValueKind == JsonValueKind.True) continue;
                var tag = release.TryGetProperty("tag_name", out var t) ? t.GetString() ?? "" : "";
                var m = PreviewTag().Match(tag);
                if (!m.Success || !int.TryParse(m.Groups[1].Value, out var build)) continue;
                var hasSetup = release.TryGetProperty("assets", out var assets) && assets.ValueKind == JsonValueKind.Array
                    && assets.EnumerateArray().Any(a => a.TryGetProperty("name", out var n) && n.GetString() == WindowsAsset);
                if (hasSetup && (best is null || build > best)) best = build;
            }
            return best;
        }
        catch (JsonException) { return null; }
    }

    /// <summary>"1.0.1725" (or "0.1.1725") -> 1725.</summary>
    public static int? Build(string? version)
    {
        var m = VersionBuild().Match(version ?? "");
        return m.Success && int.TryParse(m.Groups[1].Value, out var b) ? b : null;
    }

    public static bool IsNewer(int? latestBuild, string? installedVersion) =>
        latestBuild is { } latest && Build(installedVersion) is { } installed && latest > installed;
}

/// <summary>
/// Updates the whole app (which carries the agent) in place: the newest
/// ubuntu-preview-N with the app zip, checked against SHA256SUMS.txt, is
/// unpacked next to the running copy and swapped in by a hidden helper after
/// the app quits. The app's own build N is in build.txt next to it.
/// </summary>
public static partial class AppUpdate
{
    public const string ZipAsset = "WECOMMANDER-Center-windows-x64.zip";
    public const string SumsAsset = "SHA256SUMS.txt";
    /// <summary>The public repository that holds only the release files (the code repository is private).</summary>
    public const string Repo = "orhanbal/wecommander-releases";

    [GeneratedRegex(@"^ubuntu-preview-(\d+)$")]
    private static partial Regex PreviewTag();

    public sealed record Release(int Build, string ZipUrl, string SumsUrl);

    /// <summary>This app's build (build.txt next to it), or null in a developer build.</summary>
    public static int? CurrentBuild(string? appDirectory = null)
    {
        try
        {
            var text = File.ReadAllText(Path.Combine(appDirectory ?? AppContext.BaseDirectory, "build.txt")).Trim();
            return int.TryParse(text, out var b) ? b : null;
        }
        catch (Exception) { return null; }
    }

    /// <summary>The newest release with the app zip and its checksums (download URLs from this repo only).</summary>
    public static Release? Latest(string releasesJson)
    {
        try
        {
            using var doc = JsonDocument.Parse(releasesJson);
            if (doc.RootElement.ValueKind != JsonValueKind.Array) return null;
            Release? best = null;
            foreach (var release in doc.RootElement.EnumerateArray())
            {
                if (release.TryGetProperty("draft", out var draft) && draft.ValueKind == JsonValueKind.True) continue;
                var tag = release.TryGetProperty("tag_name", out var t) ? t.GetString() ?? "" : "";
                var m = PreviewTag().Match(tag);
                if (!m.Success || !int.TryParse(m.Groups[1].Value, out var build)) continue;
                if (!release.TryGetProperty("assets", out var assets) || assets.ValueKind != JsonValueKind.Array) continue;
                string? zip = null, sums = null;
                var prefix = $"https://github.com/{Repo}/releases/download/{tag}/";
                foreach (var a in assets.EnumerateArray())
                {
                    var name = a.TryGetProperty("name", out var n) ? n.GetString() : null;
                    var url = a.TryGetProperty("browser_download_url", out var u) ? u.GetString() : null;
                    if (url is null || !url.StartsWith(prefix, StringComparison.Ordinal)) continue;
                    if (name == ZipAsset) zip = url;
                    else if (name == SumsAsset) sums = url;
                }
                if (zip is not null && sums is not null && (best is null || build > best.Build)) best = new Release(build, zip, sums);
            }
            return best;
        }
        catch (JsonException) { return null; }
    }

    public static bool IsNewer(Release? latest, int? current) => latest is not null && current is { } c && latest.Build > c;

    /// <summary>The SHA-256 (lowercase hex) for <paramref name="asset"/> in a SHA256SUMS.txt, or null.</summary>
    public static string? ExpectedHash(string sums, string asset)
    {
        string? found = null;
        foreach (var raw in sums.Split('\n'))
        {
            var line = raw.Trim();
            var m = Regex.Match(line, @"^([a-fA-F0-9]{64})\s+\*?(.+)$");
            if (!m.Success || m.Groups[2].Value != asset) continue;
            if (found is not null) return null; // not unique
            found = m.Groups[1].Value.ToLowerInvariant();
        }
        return found;
    }

    /// <summary>
    /// The helper (PowerShell, no console) that waits for the app to quit,
    /// swaps the new files in (keeping the old copy until the new one is in
    /// place) and starts the app again. While it works it shows a small
    /// "WECOMMANDER güncelleniyor" window with a progress bar, so the update
    /// never looks like the app just vanished; it writes
    /// <paramref name="readyFile"/> once that window is up, and the app waits
    /// for it before quitting. It runs from the temp folder: a process whose
    /// current folder is inside the app folder would stop the swap (Windows
    /// does not rename a folder in use). When the swap does not happen, the
    /// reason goes to <paramref name="failFile"/>; the app shows it at its
    /// next start. The window is a nicety: if it cannot be shown, the swap
    /// still runs.
    /// </summary>
    /// <summary>The arguments the swap helper starts the new version with.</summary>
    public static string RestartArguments(bool silent, bool reopenWindow) =>
        !silent ? "--updated" : reopenWindow ? "--updated --silent-update" : "--updated --silent-update --hidden";

    /// <param name="silent">
    /// An update the platform admin required, or one requested from another
    /// app: no progress window, and the app comes back in the background
    /// (--hidden) unless <paramref name="reopenWindow"/>.
    /// </param>
    public static string SwapScript(string appDir, string newDir, int appPid, string failFile, string? readyFile = null, string exeName = "WecommanderCenter.exe",
        bool silent = false, bool reopenWindow = false)
    {
        static string Q(string s) => "'" + s.Replace("'", "''") + "'";
        var old = appDir.TrimEnd('\\') + ".old";
        return string.Join("\n",
            "$ErrorActionPreference='Stop'",
            "Set-Location -LiteralPath ([IO.Path]::GetTempPath())",
            $"$app={Q(appDir.TrimEnd('\\'))}; $new={Q(newDir)}; $old={Q(old)}; $fail={Q(failFile)}; $ready={(readyFile is null ? "$null" : Q(readyFile))}",
            // The progress window.
            "$form=$null; $label=$null; $bar=$null",
            silent ? "if($false) {" : "try {",
            // Sharp on scaled screens (125 %, 150 %): the window says it handles the
            // scale itself; otherwise Windows stretches a 100 % bitmap and it is blurry.
            "  try { Add-Type -Name Dpi -Namespace Wc -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v); [DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware(); [DllImport(\"user32.dll\")] public static extern uint GetDpiForSystem();'; if(-not [Wc.Dpi]::SetProcessDpiAwarenessContext([IntPtr](-4))){ [void][Wc.Dpi]::SetProcessDPIAware() } } catch {}",
            "  $s=1.0; try { $s=[Wc.Dpi]::GetDpiForSystem()/96.0 } catch {}; function Px($v){ [int][math]::Round($v*$s) }",
            "  Add-Type -AssemblyName System.Windows.Forms, System.Drawing",
            "  [System.Windows.Forms.Application]::EnableVisualStyles()",
            "  $form=New-Object System.Windows.Forms.Form",
            "  $form.Text='WECOMMANDER'; $form.FormBorderStyle='FixedDialog'; $form.ControlBox=$false; $form.MaximizeBox=$false; $form.MinimizeBox=$false",
            "  $form.StartPosition='CenterScreen'; $form.TopMost=$true; $form.ShowInTaskbar=$true",
            "  $form.Font=New-Object System.Drawing.Font('Segoe UI',10); $form.AutoScaleMode='None'; $form.ClientSize=New-Object System.Drawing.Size((Px 400),(Px 112))",
            L.T("  $title=New-Object System.Windows.Forms.Label; $title.AutoSize=$false; $title.SetBounds((Px 20),(Px 14),(Px 360),(Px 26)); $title.Font=New-Object System.Drawing.Font('Segoe UI Semibold',11); $title.Text='WECOMMANDER güncelleniyor'"),
            L.T("  $label=New-Object System.Windows.Forms.Label; $label.AutoSize=$false; $label.SetBounds((Px 20),(Px 42),(Px 360),(Px 22)); $label.Text='Uygulama kapanıyor…'"),
            "  $bar=New-Object System.Windows.Forms.ProgressBar; $bar.SetBounds((Px 20),(Px 72),(Px 360),(Px 16)); $bar.Minimum=0; $bar.Maximum=100; $bar.Value=60",
            "  $form.Controls.AddRange(@($title,$label,$bar)); $form.WindowState='Normal'; $form.Show(); $form.Visible=$true; $form.BringToFront(); $form.Activate(); [System.Windows.Forms.Application]::DoEvents()",
            silent ? "}" : "} catch { $form=$null }",
            "function Step($text,$value){ if($form){ try { $label.Text=$text; $bar.Value=$value; [System.Windows.Forms.Application]::DoEvents() } catch {} } }",
            "function WaitUi($ms){ $end=[DateTime]::UtcNow.AddMilliseconds($ms); do { if($form){ try { [System.Windows.Forms.Application]::DoEvents() } catch {} }; Start-Sleep -Milliseconds 50 } while([DateTime]::UtcNow -lt $end) }",
            "if($ready){ try { Set-Content -LiteralPath $ready -Value 'ok' } catch {} }",
            $"$i=0; while((Get-Process -Id {appPid} -ErrorAction SilentlyContinue) -and $i -lt 300){{ WaitUi 100; $i++ }}",
            L.T("Step 'Eski sürüm kapatılıyor…' 68"),
            // Everything still running from the app folder (agent, core, a second copy).
            "Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($app + '\\',[StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force -ErrorAction SilentlyContinue",
            "WaitUi 800",
            "if(Test-Path -LiteralPath $old){ Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue }",
            L.T("Step 'Yeni sürüm yerleştiriliyor…' 80"),
            "$moved=$false; $why=''",
            "for($i=0;$i -lt 30 -and -not $moved;$i++){ try { Rename-Item -LiteralPath $app -NewName (Split-Path $old -Leaf); $moved=$true } catch { $why=$_.Exception.Message; WaitUi 1000 } }",
            "if($moved){ try { Move-Item -LiteralPath $new -Destination $app; Remove-Item -LiteralPath $fail -Force -ErrorAction SilentlyContinue } catch { $why=$_.Exception.Message; Rename-Item -LiteralPath $old -NewName (Split-Path $app -Leaf); $moved=$false } }",
            "if(-not $moved){ New-Item -ItemType Directory -Force -Path (Split-Path $fail) | Out-Null; Set-Content -LiteralPath $fail -Value $why -Encoding UTF8 }",
            L.T("if($moved){ Step 'WECOMMANDER başlatılıyor…' 95 } else { Step 'Güncelleme tamamlanamadı; mevcut sürüm açılıyor…' 95 }"),
            $"Start-Process -FilePath (Join-Path $app {Q(exeName)}) -WorkingDirectory $app -ArgumentList '{RestartArguments(silent, reopenWindow)}'",
            L.T("Step 'Hazır.' 100"),
            silent ? "" : "WaitUi 2500",
            "if($form){ try { $form.Close() } catch {} }",
            "if($moved){ Start-Sleep -Seconds 3; Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue }");
    }
}
