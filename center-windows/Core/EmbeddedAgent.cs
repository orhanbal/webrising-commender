using System.Diagnostics;
using System.Text.Json;

namespace Wecommander.Center.Core;

/// <summary>A started agent process (real or, in tests, fake).</summary>
public interface IAgentProcess : IDisposable
{
    bool HasExited { get; }
    int? ExitCode { get; }
    void Kill();
}

/// <summary>Starts agent processes; the real one never opens a window.</summary>
public interface IAgentLauncher
{
    IAgentProcess Start(ProcessStartInfo info);
    /// <summary>Runs to the end; returns the exit code and all output.</summary>
    Task<(int ExitCode, string Output)> RunAsync(ProcessStartInfo info, TimeSpan timeout);
}

public sealed class HiddenProcessLauncher : IAgentLauncher
{
    private sealed class Running(Process process) : IAgentProcess
    {
        public bool HasExited { get { try { return process.HasExited; } catch (Exception) { return true; } } }
        public int? ExitCode { get { try { return process.HasExited ? process.ExitCode : null; } catch (Exception) { return null; } } }
        public void Kill() { try { if (!process.HasExited) { process.Kill(entireProcessTree: true); process.WaitForExit(3000); } } catch (Exception) { } }
        public void Dispose() => process.Dispose();
    }

    public IAgentProcess Start(ProcessStartInfo info)
    {
        var process = Process.Start(info) ?? throw new InvalidOperationException("agent did not start");
        // Its output goes to agent.log (kept under 1 MB, one older copy); the pipes are always drained so it never blocks.
        if (info.RedirectStandardOutput) { process.OutputDataReceived += (_, e) => AgentLog.Write(e.Data); process.BeginOutputReadLine(); }
        if (info.RedirectStandardError) { process.ErrorDataReceived += (_, e) => AgentLog.Write(e.Data); process.BeginErrorReadLine(); }
        return new Running(process);
    }

    public async Task<(int ExitCode, string Output)> RunAsync(ProcessStartInfo info, TimeSpan timeout)
    {
        using var process = Process.Start(info) ?? throw new InvalidOperationException("agent did not start");
        var stdout = process.StandardOutput.ReadToEndAsync();
        var stderr = process.StandardError.ReadToEndAsync();
        using var cts = new CancellationTokenSource(timeout);
        try { await process.WaitForExitAsync(cts.Token).ConfigureAwait(false); }
        catch (OperationCanceledException)
        {
            try { process.Kill(entireProcessTree: true); } catch (Exception) { }
            return (-1, "timed out");
        }
        return (process.ExitCode, (await stdout.ConfigureAwait(false)) + (await stderr.ConfigureAwait(false)));
    }
}

/// <summary>
/// The WECOMMANDER agent shipped inside the app (webrising-commender.exe next
/// to it). The app pairs it with a one-time code from the signed-in account
/// and runs it as a hidden child process: no installer, no scheduled task, no
/// console window. Quitting the app stops it; the app starts with Windows.
/// </summary>
public sealed class EmbeddedAgent : IDisposable
{
    public const string ExeName = "webrising-commender.exe";

    private readonly IAgentLauncher _launcher;
    private readonly AgentWatchdog _watchdog = new();
    private readonly object _gate = new();
    private IAgentProcess? _process;

    public string AgentExe { get; }
    public string ConfigPath { get; }

    public EmbeddedAgent(string agentExe, string configPath, IAgentLauncher? launcher = null)
    {
        AgentExe = agentExe;
        ConfigPath = configPath;
        _launcher = launcher ?? new HiddenProcessLauncher();
    }

    /// <summary>The agent next to the app; the pairing where the agent keeps it (%APPDATA%).</summary>
    public static EmbeddedAgent ForThisApp() => new(
        Path.Combine(AppContext.BaseDirectory, ExeName),
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "webrising-commender", "agent.json"));

    /// <summary>Folder the agent may use by default (~/WECOMMANDER).</summary>
    public static string DefaultRoot =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "WECOMMANDER");

    /// <summary>This app build carries the agent.</summary>
    public bool Available => File.Exists(AgentExe);
    public bool Paired => File.Exists(ConfigPath);
    public bool Running { get { lock (_gate) return _process is { HasExited: false }; } }
    /// <summary>Why the last start or pairing failed (Turkish), or null.</summary>
    public string? LastError { get; private set; }

    public AgentStatus Status(bool keepRunning) => new(
        Running ? AgentRunState.Running : Paired ? AgentRunState.Stopped : AgentRunState.NotInstalled,
        AgentMode.Embedded, keepRunning);

    public static ProcessStartInfo HiddenStartInfo(string exe, IEnumerable<string> arguments, bool capture)
    {
        var info = new ProcessStartInfo(exe)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WindowStyle = ProcessWindowStyle.Hidden,
            RedirectStandardOutput = capture,
            RedirectStandardError = capture,
            RedirectStandardInput = false,
            WorkingDirectory = Path.GetDirectoryName(exe) ?? "",
        };
        foreach (var a in arguments) info.ArgumentList.Add(a);
        return info;
    }

    /// <summary>The agent watches this process and exits with it (crash, Task Manager, an installer).</summary>
    public const string ParentEnv = "WECOMMANDER_PARENT_PID";

    public ProcessStartInfo RunStartInfo()
    {
        var info = HiddenStartInfo(AgentExe, ["--config", ConfigPath, "run"], capture: true);
        info.Environment[ParentEnv] = Environment.ProcessId.ToString(System.Globalization.CultureInfo.InvariantCulture);
        return info;
    }

    public ProcessStartInfo EnrollStartInfo(string server, string pairingCode, string allowedRoot) =>
        HiddenStartInfo(AgentExe, ["--config", ConfigPath, "enroll", "--control-url", server.TrimEnd('/'),
            "--pairing-code", pairingCode, "--allowed-root", allowedRoot], capture: true);

    /// <summary>
    /// Pairs this computer with the signed-in account. An existing pairing is
    /// kept as agent.json.bak and put back when the new one fails. The code
    /// never appears in errors.
    /// </summary>
    public async Task<bool> PairAsync(string server, string pairingCode, string? allowedRoot = null)
    {
        var root = allowedRoot ?? DefaultRoot;
        var backup = ConfigPath + ".bak";
        try
        {
            Directory.CreateDirectory(root);
            Directory.CreateDirectory(Path.GetDirectoryName(ConfigPath)!);
            var wasRunning = Running;
            Stop();
            if (Paired) File.Copy(ConfigPath, backup, overwrite: true);
            if (Paired) File.Delete(ConfigPath);
            var (code, output) = await _launcher.RunAsync(EnrollStartInfo(server, pairingCode, root), TimeSpan.FromSeconds(60)).ConfigureAwait(false);
            if (code != 0 || !Paired)
            {
                Restore(backup);
                LastError = L.T("Bu bilgisayar hesaba bağlanamadı: ") + Redact(output, pairingCode);
                if (wasRunning) Start();
                return false;
            }
            LastError = null;
            _watchdog.Reset();
            return true;
        }
        catch (Exception e)
        {
            Restore(backup);
            LastError = L.T("Bu bilgisayar hesaba bağlanamadı: ") + Redact(e.Message, pairingCode);
            return false;
        }
    }

    private void Restore(string backup)
    {
        try { if (!Paired && File.Exists(backup)) File.Move(backup, ConfigPath); } catch (Exception) { }
    }

    public static string Redact(string text, string secret)
    {
        var t = (text ?? "").Trim();
        if (!string.IsNullOrEmpty(secret)) t = t.Replace(secret, "[REDACTED]");
        if (t.Length > 300) t = t[..300] + "…";
        return t.Length == 0 ? L.T("bilinmeyen hata") : t;
    }

    public ProcessStartInfo AllowedFoldersStartInfo(IEnumerable<string>? set = null, bool dryRun = false)
    {
        var args = new List<string> { "--config", ConfigPath, "allowed-roots", "--json" };
        if (dryRun) args.Add("--dry-run");
        foreach (var path in set ?? []) { args.Add("--set"); args.Add(path); }
        return HiddenStartInfo(AgentExe, args, capture: true);
    }

    /// <summary>The folders the agent may use, as the agent itself reads them; null (with LastError) when it cannot say.</summary>
    public async Task<IReadOnlyList<AllowedFolder>?> AllowedFoldersAsync()
    {
        if (!Available || !Paired) return [];
        return await RunAllowedFoldersAsync(AllowedFoldersStartInfo()).ConfigureAwait(false);
    }

    /// <summary>Checks a new list without saving it: its warnings come back, nothing changes.</summary>
    public async Task<IReadOnlyList<AllowedFolder>?> CheckAllowedFoldersAsync(IReadOnlyList<string> paths)
    {
        if (paths.Count == 0) { LastError = L.T("En az bir klasör kalmalı."); return null; }
        return await RunAllowedFoldersAsync(AllowedFoldersStartInfo(paths, dryRun: true)).ConfigureAwait(false);
    }

    /// <summary>
    /// Replaces the whole list (each must be an existing folder; the agent
    /// checks and stores them) and restarts a running agent so it applies at once.
    /// </summary>
    public async Task<IReadOnlyList<AllowedFolder>?> SetAllowedFoldersAsync(IReadOnlyList<string> paths)
    {
        if (paths.Count == 0) { LastError = L.T("En az bir klasör kalmalı."); return null; }
        var folders = await RunAllowedFoldersAsync(AllowedFoldersStartInfo(paths)).ConfigureAwait(false);
        if (folders is not null && Running)
        {
            Stop();
            Start();
        }
        return folders;
    }

    private async Task<IReadOnlyList<AllowedFolder>?> RunAllowedFoldersAsync(ProcessStartInfo info)
    {
        try
        {
            var (code, output) = await _launcher.RunAsync(info, TimeSpan.FromSeconds(30)).ConfigureAwait(false);
            if (code == 0 && AllowedFolder.Parse(output) is { } folders) { LastError = null; return folders; }
            LastError = L.T("Klasörler kaydedilemedi: ") + AllowedFolder.FirstLine(output);
        }
        catch (Exception e) { LastError = L.T("Klasörler kaydedilemedi: ") + e.Message; }
        return null;
    }

    /// <summary>Starts the paired agent hidden; no-op while it runs.</summary>
    public bool Start()
    {
        lock (_gate)
        {
            if (_process is { HasExited: false }) return true;
            _process?.Dispose();
            _process = null;
            if (!Available) { LastError = L.T("Uygulamanın içindeki ajan bulunamadı; uygulamayı yeniden kur."); return false; }
            if (!Paired) { LastError = null; return false; }
            try
            {
                _process = _launcher.Start(RunStartInfo());
                LastError = null;
                return true;
            }
            catch (Exception e)
            {
                LastError = L.T("Ajan başlatılamadı: ") + e.Message;
                return false;
            }
        }
    }

    public void Stop()
    {
        lock (_gate)
        {
            _process?.Kill();
            _process?.Dispose();
            _process = null;
        }
    }

    /// <summary>
    /// Called every few seconds: while the owner wants it on and it is paired,
    /// starts it again after it stopped (0 s, 30 s, 2 min, then gives up).
    /// </summary>
    public WatchdogAction Tick(bool keepRunning, DateTimeOffset now)
    {
        var action = _watchdog.Next(keepRunning, Status(keepRunning), now);
        if (action == WatchdogAction.Start) Start();
        return action;
    }

    public void ResetWatchdog() => _watchdog.Reset();

    public void Dispose() => Stop();
}


/// <summary>A folder the AI may use on this computer, with the agent's warnings about it.</summary>
public sealed record AllowedFolder(string Path, bool Exists, IReadOnlyList<string> Warnings)
{
    /// <summary>Reads the agent's <c>allowed-roots --json</c> answer; null when it is not one.</summary>
    public static IReadOnlyList<AllowedFolder>? Parse(string output)
    {
        foreach (var line in (output ?? "").Split('\n'))
        {
            var text = line.Trim();
            if (!text.StartsWith('{')) continue;
            try
            {
                using var doc = JsonDocument.Parse(text);
                if (!doc.RootElement.TryGetProperty("allowedRoots", out var roots)) continue;
                return roots.EnumerateArray().Select(r => new AllowedFolder(
                    r.GetProperty("path").GetString() ?? "",
                    r.TryGetProperty("exists", out var e) && e.GetBoolean(),
                    r.TryGetProperty("warnings", out var w) ? w.EnumerateArray().Select(x => x.GetString() ?? "").ToList() : [])).ToList();
            }
            catch (JsonException) { }
        }
        return null;
    }

    /// <summary>The agent's error without its backtrace.</summary>
    public static string FirstLine(string output)
    {
        var line = (output ?? "").Split('\n').Select(l => l.Trim()).FirstOrDefault(l => l.Length > 0) ?? "";
        if (line.StartsWith("Error: ", StringComparison.Ordinal)) line = line[7..];
        return line.Length == 0 ? L.T("bilinmeyen hata") : line.Length > 300 ? line[..300] + "…" : line;
    }

    /// <summary>What to tell the person before allowing this folder; null when it is an ordinary folder.</summary>
    public static string? WarningText(IEnumerable<string> warnings)
    {
        var list = warnings.ToList();
        if (list.Contains("whole_disk")) return L.T("Bu, diskin tamamı: yapay zekâ bu diskteki her dosyaya ulaşabilir, parolaların ve anahtarların durduğu klasörler dahil.");
        if (list.Contains("system")) return L.T("Bu, işletim sisteminin klasörü: içindeki bir değişiklik bilgisayarı bozabilir.");
        if (list.Contains("home")) return L.T("Bu, kullanıcı klasörünün tamamı: tarayıcı verileri, SSH anahtarları ve uygulama ayarları da içinde.");
        return null;
    }
}

/// <summary>
/// %LOCALAPPDATA%\WECOMMANDER\agent.log: what the embedded agent prints
/// (connects, disconnects, errors), so a computer that shows as offline can
/// be explained. Kept under 1 MB with one older copy (agent.log.1). Never throws.
/// </summary>
public static class AgentLog
{
    private const long MaxBytes = 1024 * 1024;
    private static readonly object Gate = new();

    public static string PathName => System.IO.Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "WECOMMANDER", "agent.log");

    public static void Write(string? line)
    {
        if (string.IsNullOrWhiteSpace(line)) return;
        try
        {
            lock (Gate)
            {
                var file = PathName;
                Directory.CreateDirectory(System.IO.Path.GetDirectoryName(file)!);
                if (File.Exists(file) && new FileInfo(file).Length > MaxBytes) File.Move(file, file + ".1", overwrite: true);
                File.AppendAllText(file, $"{DateTimeOffset.Now:yyyy-MM-dd HH:mm:ss} {line}\n");
            }
        }
        catch (Exception) { }
    }
}
