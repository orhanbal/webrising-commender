using System.ComponentModel;
using System.IO.Pipes;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Wecommander.Center.Core;

// Yönetici yardımcısı (admin helper): WECOMMANDER itself never runs as
// administrator. The optional Windows service WECOMMANDER-Helper (the agent
// exe in "helper-service" mode, LocalSystem, installed once with one UAC
// prompt) does a fixed allowlist of admin actions for the machine's owner
// over the pipe \\.\pipe\WECOMMANDER-Helper: one JSON line per request, one
// request per connection. AI commands never go through it.
//
// Here: the requests (built and checked before anything is sent), the
// replies, the error texts, the install / uninstall / status command lines,
// the first-run decision and the elevated command line for a one-off UAC
// action. The transport is an interface so all of it is tested without a pipe.

/// <summary>Kurulu değil, kurulu (durmuş) or çalışıyor.</summary>
public enum AdminHelperState { NotInstalled, Installed, Running }

/// <summary>What <c>helper status</c> printed.</summary>
public sealed record AdminHelperStatus(bool Installed, bool Running, string? Version, IReadOnlyList<string> Owners)
{
    public static readonly AdminHelperStatus None = new(false, false, null, []);
    public AdminHelperState State => Running ? AdminHelperState.Running : Installed ? AdminHelperState.Installed : AdminHelperState.NotInstalled;
}

/// <summary>The helper's answer: <c>{"ok":true,"output":"..."}</c> or <c>{"ok":false,"error":"..."}</c>.</summary>
public sealed record AdminHelperReply(bool Ok, string? Output = null, string? Error = null, string? Version = null)
{
    /// <summary>Nothing answered on the pipe (not installed, stopped, timed out).</summary>
    public bool Unavailable => !Ok && Error == AdminHelper.ErrorUnavailable;
}

public enum AdminActionOutcome { Done, Failed, NeedsApproval }

/// <summary>How a change that may need admin rights ended; <c>Message</c> says why when it did not.</summary>
public sealed record AdminActionResult(AdminActionOutcome Outcome, string? Message = null, bool ViaHelper = false);

/// <summary>Sends one request line and returns the one reply line.</summary>
public interface IAdminHelperTransport
{
    Task<string> ExchangeAsync(string requestLine, TimeSpan timeout, CancellationToken cancel);
}

/// <summary>
/// The real transport: \\.\pipe\WECOMMANDER-Helper on this computer. An
/// optional check of the server end (the app checks that the pipe is served
/// by the helper's exe in Program Files, so a program of this user that took
/// the name first is not trusted).
/// </summary>
public sealed class PipeAdminHelperTransport(Func<NamedPipeClientStream, bool>? verifyServer = null) : IAdminHelperTransport
{
    public const string PipeName = "WECOMMANDER-Helper";
    /// <summary>A reply longer than this is not the helper's.</summary>
    public const int MaxReply = 1 << 20;
    public static readonly TimeSpan ConnectTimeout = TimeSpan.FromMilliseconds(1500);

    public async Task<string> ExchangeAsync(string requestLine, TimeSpan timeout, CancellationToken cancel)
    {
        using var timer = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        timer.CancelAfter(timeout);
        await using var pipe = new NamedPipeClientStream(".", PipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
        // Windows waits for a pipe that does not exist yet: a short wait, so
        // "not installed" is known at once (the helper answers in milliseconds).
        var connect = (int)Math.Clamp(timeout.TotalMilliseconds, 1, ConnectTimeout.TotalMilliseconds);
        await pipe.ConnectAsync(connect, timer.Token).ConfigureAwait(false);
        if (verifyServer is not null && !verifyServer(pipe)) throw new IOException("pipe server is not the helper");
        var bytes = Encoding.UTF8.GetBytes(requestLine.TrimEnd('\r', '\n') + "\n");
        await pipe.WriteAsync(bytes, timer.Token).ConfigureAwait(false);
        await pipe.FlushAsync(timer.Token).ConfigureAwait(false);
        using var reply = new MemoryStream();
        var buffer = new byte[4096];
        while (reply.Length <= MaxReply)
        {
            var read = await pipe.ReadAsync(buffer, timer.Token).ConfigureAwait(false);
            if (read <= 0) break;
            var newline = Array.IndexOf(buffer, (byte)'\n', 0, read);
            reply.Write(buffer, 0, newline >= 0 ? newline : read);
            if (newline >= 0) break;
        }
        return Encoding.UTF8.GetString(reply.ToArray());
    }
}

/// <summary>Typed calls to the helper; every one answers, none throws (except when <c>cancel</c> fires).</summary>
public sealed class AdminHelperClient(IAdminHelperTransport transport, TimeSpan? timeout = null)
{
    public TimeSpan Timeout { get; } = timeout ?? AdminHelper.DefaultTimeout;

    public Task<AdminHelperReply> PingAsync(CancellationToken cancel = default) => CallAsync(AdminHelper.Ping(), cancel);

    public Task<AdminHelperReply> ServiceActionAsync(string name, string action, CancellationToken cancel = default) =>
        CallAsync(AdminHelper.ServiceAction(name, action), cancel);

    public Task<AdminHelperReply> ServiceStartModeAsync(string name, string mode, CancellationToken cancel = default) =>
        CallAsync(AdminHelper.ServiceStartMode(name, mode), cancel);

    public Task<AdminHelperReply> ScheduledTaskAsync(string path, string action, CancellationToken cancel = default) =>
        CallAsync(AdminHelper.ScheduledTask(path, action), cancel);

    public Task<AdminHelperReply> PowerAsync(string action, int delaySeconds, CancellationToken cancel = default) =>
        CallAsync(AdminHelper.Power(action, delaySeconds), cancel);

    /// <summary>The helper answers ping: it is installed, running and lets this user in.</summary>
    public async Task<bool> AvailableAsync(CancellationToken cancel = default) => (await PingAsync(cancel).ConfigureAwait(false)).Ok;

    /// <summary>Sends a request line (null: it did not pass the checks, refused before sending).</summary>
    public async Task<AdminHelperReply> CallAsync(string? request, CancellationToken cancel = default)
    {
        if (request is null) return new AdminHelperReply(false, Error: AdminHelper.ErrorInvalid);
        if (Encoding.UTF8.GetByteCount(request) + 1 > AdminHelper.MaxRequest) return new AdminHelperReply(false, Error: AdminHelper.ErrorTooLarge);
        string line;
        try { line = await transport.ExchangeAsync(request, Timeout, cancel).ConfigureAwait(false); }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested) { throw; }
        catch (Exception e) when (e is OperationCanceledException or TimeoutException or IOException or UnauthorizedAccessException or InvalidOperationException or PlatformNotSupportedException)
        {
            return new AdminHelperReply(false, Error: AdminHelper.ErrorUnavailable);
        }
        return AdminHelper.ParseReply(line);
    }
}

public static class AdminHelper
{
    public const string ServiceName = "WECOMMANDER-Helper";
    public const int Version = 1;
    /// <summary>The helper refuses a longer request line.</summary>
    public const int MaxRequest = 16 * 1024;
    public const int MaxTaskPath = 260;
    public const int MaxPowerDelay = 600;
    public static readonly TimeSpan DefaultTimeout = TimeSpan.FromSeconds(5);
    /// <summary>How long <c>helper status</c> may take.</summary>
    public static readonly TimeSpan StatusTimeout = TimeSpan.FromSeconds(15);

    // Errors: the helper's own codes and the client's.
    public const string ErrorNotOwner = "not_owner";
    public const string ErrorUnknownOp = "unknown_op";
    public const string ErrorUnavailable = "unavailable";
    public const string ErrorInvalid = "invalid_request";
    public const string ErrorTooLarge = "too_large";
    public const string ErrorBadReply = "bad_reply";
    // More codes of the agent's helper (crates/agent windows_helper.rs).
    public const string ErrorRequestTooLarge = "request_too_large";
    public const string ErrorUnsupportedVersion = "unsupported_version";
    public const string ErrorBadRequest = "bad_request";
    public const string ErrorProtected = "protected_service";

    /// <summary>BUILTIN\Administrators.</summary>
    public const string AdministratorsSid = "S-1-5-32-544";

    public static readonly string[] ServiceActions = ["start", "stop", "restart"];
    public static readonly string[] StartModes = ["auto", "manual", "disabled"];
    public static readonly string[] TaskActions = ["enable", "disable", "run", "end", "delete"];
    public static readonly string[] PowerActions = ["restart", "shutdown"];

    // ---- requests ----

    private static string Line(JsonObject o) => o.ToJsonString(new JsonSerializerOptions { WriteIndented = false });

    private static JsonObject Op(string op) => new() { ["v"] = Version, ["op"] = op };

    public static string Ping() => Line(Op("ping"));

    /// <summary>The agent's rule: letters, digits and _ . @ - (not first), at most 256.</summary>
    public static bool ValidServiceName(string? name) =>
        !string.IsNullOrEmpty(name) && name.Length <= 256 && name[0] != '-'
        && name.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '.' or '@' or '-');

    /// <summary>Never the helper's own service (the helper refuses it too, with the protected list).</summary>
    private static bool ChangeableService(string? name) =>
        ValidServiceName(name) && !string.Equals(name, ServiceName, StringComparison.OrdinalIgnoreCase);

    public static string? ServiceAction(string name, string action) =>
        ChangeableService(name) && ServiceActions.Contains(action)
            ? Line(new JsonObject { ["v"] = Version, ["op"] = "service_action", ["name"] = name, ["action"] = action })
            : null;

    public static string? ServiceStartMode(string name, string mode) =>
        ChangeableService(name) && StartModes.Contains(mode)
            ? Line(new JsonObject { ["v"] = Version, ["op"] = "service_start_mode", ["name"] = name, ["mode"] = mode })
            : null;

    /// <summary>Starts with \, no quotes or control characters, at most 260 characters.</summary>
    public static bool ValidTaskPath(string? path) =>
        !string.IsNullOrEmpty(path) && path.Length <= MaxTaskPath && path[0] == '\\'
        && !path.Any(c => c == '"' || char.IsControl(c));

    /// <summary>Delete only in \WECOMMANDER\ (the same rule as <see cref="LocalTasks.Delete"/>).</summary>
    public static string? ScheduledTask(string path, string action)
    {
        if (!ValidTaskPath(path) || !TaskActions.Contains(action)) return null;
        if (action == "delete" && LocalTasks.DeleteRefusal(path) is not null) return null;
        return Line(new JsonObject { ["v"] = Version, ["op"] = "scheduled_task", ["path"] = path, ["action"] = action });
    }

    public static string? Power(string action, int delaySeconds) =>
        PowerActions.Contains(action) && delaySeconds is >= 0 and <= MaxPowerDelay
            ? Line(new JsonObject { ["v"] = Version, ["op"] = "power", ["action"] = action, ["delaySeconds"] = delaySeconds })
            : null;

    /// <summary>
    /// The helper's scheduled_task request for a schtasks command of the
    /// Zamanlayıcılar screen (/run, /end, /change … /enable|/disable,
    /// /delete … /f); null for anything else (creating a task is not on the list).
    /// </summary>
    public static (string Path, string Action)? TaskOperation(IReadOnlyList<string> schtasksArgs)
    {
        static bool Is(string a, string b) => string.Equals(a, b, StringComparison.OrdinalIgnoreCase);
        var a = schtasksArgs;
        if (a.Count < 3 || !Is(a[1], "/tn")) return null;
        var path = a[2];
        (string, string)? op = a.Count switch
        {
            3 when Is(a[0], "/run") => (path, "run"),
            3 when Is(a[0], "/end") => (path, "end"),
            4 when Is(a[0], "/change") && Is(a[3], "/enable") => (path, "enable"),
            4 when Is(a[0], "/change") && Is(a[3], "/disable") => (path, "disable"),
            4 when Is(a[0], "/delete") && Is(a[3], "/f") => (path, "delete"),
            _ => null,
        };
        return op is { } o && ScheduledTask(o.Item1, o.Item2) is not null ? o : null;
    }

    // ---- replies ----

    public static AdminHelperReply ParseReply(string? line)
    {
        if (string.IsNullOrWhiteSpace(line)) return new AdminHelperReply(false, Error: ErrorBadReply);
        try
        {
            if (JsonNode.Parse(line.Trim()) is not JsonObject o) return new AdminHelperReply(false, Error: ErrorBadReply);
            var ok = o["ok"] is JsonValue v && v.GetValueKind() == JsonValueKind.True;
            var output = Str(o["output"]);
            var version = Str(o["version"]);
            var error = Str(o["error"]);
            return ok ? new AdminHelperReply(true, output, null, version)
                : new AdminHelperReply(false, output, string.IsNullOrWhiteSpace(error) ? ErrorBadReply : error, version);
        }
        catch (JsonException) { return new AdminHelperReply(false, Error: ErrorBadReply); }
    }

    private static string? Str(JsonNode? n) => n is JsonValue v && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : null;

    /// <summary>Why it did not work, for the owner. A message of the helper itself is shown as it came.</summary>
    public static string ErrorText(AdminHelperReply reply) => reply.Error switch
    {
        null when reply.Ok => "",
        ErrorNotOwner => L.T("Yönetici yardımcısı bu Windows hesabına izin vermiyor. Ayarlar'dan yardımcıyı bu hesapla yeniden kur."),
        ErrorUnknownOp or ErrorUnsupportedVersion => L.T("Yönetici yardımcısı bu işlemi tanımıyor; WECOMMANDER'ı güncelle."),
        ErrorProtected => L.T("Bu servis korunuyor; değiştirilemez."),
        ErrorUnavailable => L.T("Yönetici yardımcısı yanıt vermedi."),
        ErrorInvalid or ErrorBadRequest => L.T("Bu işlem yönetici yardımcısına gönderilemez."),
        ErrorTooLarge or ErrorRequestTooLarge => L.T("İstek çok uzun."),
        ErrorBadReply or null => L.T("Yönetici yardımcısının yanıtı okunamadı."),
        var other => other,
    };

    /// <summary>
    /// The JSON line of <c>helper status</c>:
    /// <c>{"installed":bool,"running":bool,"version":"...","owners":[sids]}</c>;
    /// <see cref="AdminHelperStatus.None"/> when it printed none (an agent without the helper).
    /// </summary>
    public static AdminHelperStatus ParseStatus(string? output)
    {
        if (string.IsNullOrWhiteSpace(output)) return AdminHelperStatus.None;
        foreach (var raw in output.Split('\n').Reverse())
        {
            var line = raw.Trim();
            if (!line.StartsWith('{')) continue;
            try
            {
                if (JsonNode.Parse(line) is not JsonObject o) continue;
                static bool True(JsonNode? n) => n is JsonValue v && v.GetValueKind() == JsonValueKind.True;
                var owners = o["owners"] is JsonArray a ? a.Select(Str).OfType<string>().ToList() : [];
                var installed = True(o["installed"]);
                return new AdminHelperStatus(installed, installed && True(o["running"]), Str(o["version"]), owners);
            }
            catch (JsonException) { }
        }
        return AdminHelperStatus.None;
    }

    /// <summary>The settings line: Kurulu / Çalışıyor / Kurulu değil.</summary>
    public static string StateText(AdminHelperState state) => state switch
    {
        AdminHelperState.Running => L.T("Çalışıyor"),
        AdminHelperState.Installed => L.T("Kurulu"),
        _ => L.T("Kurulu değil"),
    };

    public static string Title => L.T("Yönetici yardımcısı");
    public static string Explanation => L.T("Hizmet başlatma, zamanlanmış görevler ve yeniden başlatma için her seferinde yönetici onayı istemez. AI komutları yine yönetici olmadan çalışır.");
    /// <summary>Pre-sign-in presence (docs/DEVICE_PRESENCE.md).</summary>
    public static string PresenceExplanation => L.T("Ayrıca bilgisayar açılır açılmaz, oturum açılmadan önce de cihazın WECOMMANDER'da görünmesini sağlar.");
    public static string InstallLabel => L.T("Kur");
    public static string UninstallLabel => L.T("Kaldır");
    public static string OfferTitle => L.T("Yönetici yardımcısı");
    public static string OfferAccept => L.T("Yönetici yardımcısını kur (önerilir)");
    public static string OfferDecline => L.T("Şimdi değil");
    /// <summary>A change was refused for want of admin rights (no restart asked).</summary>
    public static string NeedsApproval => L.T("Bu işlem yönetici onayı istiyor.");
    /// <summary>The button that runs that one command with a UAC prompt.</summary>
    public static string ApproveAndRun => L.T("Yönetici onayıyla yap");
    public static string Declined => L.T("Yönetici onayı verilmedi.");
    public static string InstalledText => L.T("Yönetici yardımcısı kuruldu.");
    public static string UninstalledText => L.T("Yönetici yardımcısı kaldırıldı.");
    public static string NoAgentText => L.T("Yönetici yardımcısı için ajan bulunamadı; WECOMMANDER'ı yeniden kur.");
    public static string InstallFailed(int code) => L.F("Yönetici yardımcısı kurulamadı (kod {0}).", code);
    public static string UninstallFailed(int code) => L.F("Yönetici yardımcısı kaldırılamadı (kod {0}).", code);
    public static string ElevatedFailed(int code) => L.F("Komut {0} koduyla bitti.", code);

    // ---- install / uninstall / status ----

    private static readonly Regex Sid = new(@"^S-1-\d+(-\d+){1,14}$", RegexOptions.CultureInvariant);

    public static bool ValidSid(string? sid) => sid is { Length: <= 184 } && Sid.IsMatch(sid);

    /// <summary><c>helper install --owner-sid S-1-5-21-…</c> (run elevated); null for a value that is not a SID.</summary>
    public static string? InstallArguments(string? ownerSid) => ValidSid(ownerSid) ? "helper install --owner-sid " + ownerSid : null;
    public const string UninstallArguments = "helper uninstall";
    public const string StatusArguments = "helper status";

    /// <summary>Where the helper's exe runs from (admin-only), for checking the pipe's server.</summary>
    public static string HelperExe(string programFiles) => Path.Combine(programFiles, "WECOMMANDER Helper", "wecommander-agent.exe");

    /// <summary>The process serving the pipe is the helper's exe (case and \\?\ prefix ignored).</summary>
    public static bool IsHelperExe(string? processPath, string programFiles)
    {
        if (string.IsNullOrWhiteSpace(processPath)) return false;
        var p = processPath.Trim();
        if (p.StartsWith(@"\\?\", StringComparison.Ordinal)) p = p[4..];
        return string.Equals(p, HelperExe(programFiles), StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// The exe that installs the helper: the agent shipped next to the app,
    /// else the separately installed one; null when neither is there.
    /// </summary>
    public static string? InstallerExe(string? embeddedExe, string? installedExe, Func<string, bool> exists)
    {
        if (!string.IsNullOrEmpty(embeddedExe) && exists(embeddedExe)) return embeddedExe;
        if (!string.IsNullOrEmpty(installedExe) && exists(installedExe)) return installedExe;
        return null;
    }

    // ---- first run ----

    /// <summary>
    /// The one-time offer: not answered yet, the helper not installed, the
    /// user a member of Administrators (also with a split token), an agent to
    /// install it from, and not an automated start (CI smoke tests).
    /// </summary>
    public static bool ShouldOffer(bool answered, AdminHelperState state, bool administratorsMember, bool canInstall, bool automated) =>
        !answered && state == AdminHelperState.NotInstalled && administratorsMember && canInstall && !automated;

    /// <summary>
    /// Member of BUILTIN\Administrators from the token's claims: an enabled
    /// group, or deny-only (UAC's filtered token while not elevated).
    /// </summary>
    public static bool AdministratorsMember(IEnumerable<(string Type, string Value)> claims) =>
        claims.Any(c => c.Value == AdministratorsSid && (c.Type == ClaimTypes.GroupSid || c.Type == ClaimTypes.DenyOnlySid));

    /// <summary>The device id in the agent's pairing (agent.json), to tell whether a device is this computer.</summary>
    public static string? DeviceId(string? agentJson)
    {
        if (string.IsNullOrWhiteSpace(agentJson)) return null;
        try { return JsonNode.Parse(agentJson) is JsonObject o && Str(o["deviceId"]) is { Length: > 0 } id ? id : null; }
        catch (JsonException) { return null; }
    }

    // ---- a refused change: the helper, else one UAC prompt ----

    /// <summary>
    /// A schtasks change of the Zamanlayıcılar screen: run directly; when
    /// Windows refuses it for want of admin rights, through the helper (when
    /// it answers and the change is on its list); otherwise the screen offers
    /// "Yönetici onayıyla yap" (<see cref="AdminActionOutcome.NeedsApproval"/>).
    /// </summary>
    /// <param name="direct">Runs schtasks as this user: (null or why not, refused for want of rights).</param>
    public static async Task<AdminActionResult> RunTaskAsync(IReadOnlyList<string> args,
        Func<IReadOnlyList<string>, (string? Error, bool Denied)> direct, AdminHelperClient? helper, CancellationToken cancel = default)
    {
        var (error, denied) = direct(args);
        if (error is null) return new AdminActionResult(AdminActionOutcome.Done);
        if (!denied) return new AdminActionResult(AdminActionOutcome.Failed, error);
        if (helper is not null && TaskOperation(args) is { } op)
        {
            var reply = await helper.ScheduledTaskAsync(op.Path, op.Action, cancel).ConfigureAwait(false);
            if (reply.Ok) return new AdminActionResult(AdminActionOutcome.Done, ViaHelper: true);
            // Not there, not this user's or too old: a UAC prompt still can.
            if (!reply.Unavailable && reply.Error is not (ErrorNotOwner or ErrorUnknownOp or ErrorUnsupportedVersion or ErrorBadReply))
                return new AdminActionResult(AdminActionOutcome.Failed, ErrorText(reply), ViaHelper: true);
        }
        return new AdminActionResult(AdminActionOutcome.NeedsApproval, NeedsApproval);
    }

    /// <summary>
    /// Runs one command with a UAC prompt (runas; no output can be read):
    /// done when it exits with 0. The caller reads the state again after.
    /// </summary>
    public static async Task<AdminActionResult> RunElevatedAsync(ICommandRunner runner, string file, IReadOnlyList<string> args)
    {
        try
        {
            var (code, _) = await runner.RunAsync(file, CommandLine(args), elevated: true).ConfigureAwait(false);
            return code == 0 ? new AdminActionResult(AdminActionOutcome.Done) : new AdminActionResult(AdminActionOutcome.Failed, ElevatedFailed(code));
        }
        catch (Exception e) when (e is Win32Exception or InvalidOperationException)
        {
            return new AdminActionResult(AdminActionOutcome.Failed, ElevationErrorText(e));
        }
    }

    /// <summary><c>helper install</c> or <c>helper uninstall</c> with one UAC prompt; null when it worked, else why not.</summary>
    public static async Task<string?> InstallAsync(ICommandRunner runner, string? agentExe, string? ownerSid, bool install)
    {
        if (agentExe is null) return NoAgentText;
        var arguments = install ? InstallArguments(ownerSid) : UninstallArguments;
        if (arguments is null) return ErrorText(new AdminHelperReply(false, Error: ErrorInvalid));
        try
        {
            var (code, _) = await runner.RunAsync(agentExe, arguments, elevated: true).ConfigureAwait(false);
            return code == 0 ? null : install ? InstallFailed(code) : UninstallFailed(code);
        }
        catch (Exception e) when (e is Win32Exception or InvalidOperationException)
        {
            return ElevationErrorText(e);
        }
    }

    /// <summary>
    /// The helper's state: running when it answers ping, else what
    /// <c>helper status</c> says (no admin needed).
    /// </summary>
    public static async Task<AdminHelperStatus> StatusAsync(AdminHelperClient helper, ICommandRunner runner, string? agentExe)
    {
        var ping = await helper.PingAsync().ConfigureAwait(false);
        if (ping.Ok) return new AdminHelperStatus(true, true, ping.Version, []);
        if (agentExe is null) return AdminHelperStatus.None;
        try
        {
            var run = runner.RunAsync(agentExe, StatusArguments);
            if (await Task.WhenAny(run, Task.Delay(StatusTimeout)).ConfigureAwait(false) != run) return AdminHelperStatus.None;
            var (_, output) = await run.ConfigureAwait(false);
            return ParseStatus(output);
        }
        catch (Exception e) when (e is Win32Exception or InvalidOperationException or IOException) { return AdminHelperStatus.None; }
    }

    // ---- a one-off elevated command ----

    /// <summary>The user said no to the UAC prompt (ERROR_CANCELLED).</summary>
    public static bool IsDeclined(Exception e) => e is Win32Exception { NativeErrorCode: 1223 };

    /// <summary>Why an elevated run did not happen.</summary>
    public static string ElevationErrorText(Exception e) => IsDeclined(e) ? Declined : e.Message;

    /// <summary>
    /// A command line for a UAC (runas) start, which takes one string: each
    /// argument quoted the way Windows programs split it again (the same rule
    /// as .NET's ArgumentList), so a task path with spaces stays one argument.
    /// </summary>
    public static string CommandLine(IEnumerable<string> args) => string.Join(" ", args.Select(Quote));

    public static string Quote(string arg)
    {
        if (arg.Length > 0 && !arg.Any(c => c is ' ' or '\t' or '\n' or '\v' or '"')) return arg;
        var sb = new StringBuilder("\"");
        var slashes = 0;
        foreach (var c in arg)
        {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') sb.Append('\\', slashes * 2 + 1).Append('"');
            else sb.Append('\\', slashes).Append(c);
            slashes = 0;
        }
        sb.Append('\\', slashes * 2).Append('"');
        return sb.ToString();
    }
}
