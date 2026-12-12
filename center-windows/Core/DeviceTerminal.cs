using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Wecommander.Center.Core;

// Terminal screen for an agent device or a shared SSH server over the gateway:
// start (POST {base}/terminal, where {base} is DeviceSubject.BasePath), read
// by polling (GET …/terminal/{sid}),
// keystrokes (POST …/input), size (POST …/resize) and stop (DELETE …).
// The window is App/DeviceTerminalWindow.cs (xterm.js in TerminalSurface);
// reading the replies, the poll pace and the keystroke queue are here and tested.

/// <summary>One poll's output. <paramref name="RemainingBytes"/> &gt; 0: more is waiting, read again at once.</summary>
public sealed record TerminalChunk(string? Text, string? DataBase64, long RemainingBytes, bool PromptDetected)
{
    public bool HasOutput => !string.IsNullOrEmpty(DataBase64) || !string.IsNullOrEmpty(Text);

    /// <summary>The bytes for the emulator: <c>dataBase64</c>, else the text as UTF-8.</summary>
    public string? OutputBase64 => !string.IsNullOrEmpty(DataBase64) ? DataBase64
        : !string.IsNullOrEmpty(Text) ? Convert.ToBase64String(Encoding.UTF8.GetBytes(Text)) : null;
}

public static class DeviceTerminal
{
    /// <summary>The window's title: "Terminal — web-01".</summary>
    public static string Title(string deviceName) => L.F("Terminal — {0}", deviceName);

    /// <summary>The size the gateway accepts (10–500 columns, 5–300 rows).</summary>
    public static (int Cols, int Rows) Clamp(int cols, int rows) => (Math.Clamp(cols, 10, 500), Math.Clamp(rows, 5, 300));

    public static JsonObject SizeBody(int cols, int rows)
    {
        var (c, r) = Clamp(cols, rows);
        return new JsonObject { ["cols"] = c, ["rows"] = r };
    }

    /// <summary>The new shell's session id; null when the reply has none.</summary>
    public static string? ParseStart(JsonNode? node) =>
        node is JsonObject o && o["sessionId"] is JsonValue v && v.GetValueKind() == JsonValueKind.String
        && Guid.TryParse(v.GetValue<string>(), out var g) ? g.ToString("D") : null;

    public static TerminalChunk? ParseChunk(JsonNode? node)
    {
        if (node is not JsonObject o) return null;
        static string? Text(JsonNode? n) => n is JsonValue v && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : null;
        var remaining = o["remainingBytes"] is JsonValue r && r.GetValueKind() == JsonValueKind.Number && r.TryGetValue<double>(out var d) && d > 0 ? (long)d : 0;
        var prompt = o["promptDetected"] is JsonValue p && p.GetValueKind() == JsonValueKind.True;
        return new TerminalChunk(Text(o["text"]), Text(o["dataBase64"]), remaining, prompt);
    }

    /// <summary>
    /// The shell is gone (it exited, or the device no longer knows the
    /// session): the screen says "Oturum kapandı." and stops reading.
    /// </summary>
    public static bool IsSessionGone(Exception e)
    {
        if (e is not GatewayException { Status: 422 or 404 or 410 } g) return false;
        var text = (g.Code + " " + g.ServerMessage).ToLowerInvariant();
        // A 404 is the device or the SSH server itself unless it names the session.
        if (g.Status != 422 && !text.Contains("session")) return false;
        return text.Contains("not found") || text.Contains("exited") || text.Contains("has exit")
            || text.Contains("no such session") || text.Contains("session closed");
    }

    public static string SessionClosed => L.T("Oturum kapandı.");

    /// <summary>
    /// Terminal is offered to admins and owners, never on an SSH server shared
    /// read-only (the gateway refuses a shell there).
    /// </summary>
    public static bool MayOpen(DeviceSubject subject, bool isAdmin) => subject.CanChange(isAdmin);

    /// <summary>A failure as one line: an SSH server's own failures first (its computer offline, shared read-only, not found).</summary>
    public static string Error(Exception e, DeviceSubject? subject = null) =>
        DeviceSubject.SshErrorText(e, subject?.IsSsh ?? false) ?? DeviceWorkspace.Error(e);
}

/// <summary>
/// How long the screen waits before the next read: at once while the device
/// has more waiting, ~400 ms while output comes (or was typed), ~1.5 s after
/// 10 s with nothing.
/// </summary>
public sealed class TerminalPollPacer(DateTimeOffset now)
{
    public static readonly TimeSpan Fast = TimeSpan.FromMilliseconds(400);
    public static readonly TimeSpan Slow = TimeSpan.FromMilliseconds(1500);
    public static readonly TimeSpan IdleAfter = TimeSpan.FromSeconds(10);

    private DateTimeOffset _last = now;

    /// <summary>The wait after a read.</summary>
    public TimeSpan Next(TerminalChunk? chunk, DateTimeOffset now)
    {
        if (chunk is { HasOutput: true }) _last = now;
        if (chunk is { RemainingBytes: > 0 }) return TimeSpan.Zero;
        return now - _last >= IdleAfter ? Slow : Fast;
    }

    /// <summary>Something was typed: read at the fast pace again.</summary>
    public void Activity(DateTimeOffset now) => _last = now;
}

/// <summary>
/// Keystrokes to the device in order: what is typed within ~30 ms goes as one
/// request, one request is in flight at a time and the rest wait behind it
/// (at most 48 KiB per request, under the gateway's 64 KiB of base64).
/// A failed send drops what was waiting and is reported once.
/// </summary>
public sealed class TerminalInputQueue
{
    public const int MaxBytes = 48 * 1024;
    public static readonly TimeSpan Coalesce = TimeSpan.FromMilliseconds(30);

    private readonly Func<byte[], Task> _send;
    private readonly Func<TimeSpan, Task> _delay;
    private readonly TimeSpan _coalesce;
    private readonly List<byte> _pending = [];
    private readonly object _gate = new();
    private bool _pumping, _closed;

    /// <summary>Raised when a send failed (on the pump's context).</summary>
    public event Action<Exception>? Failed;

    public TerminalInputQueue(Func<byte[], Task> send, TimeSpan? coalesce = null, Func<TimeSpan, Task>? delay = null)
    {
        _send = send;
        _coalesce = coalesce ?? Coalesce;
        _delay = delay ?? (t => t > TimeSpan.Zero ? Task.Delay(t) : Task.CompletedTask);
    }

    /// <summary>The pump's task while it runs (tests wait on it).</summary>
    public Task Idle { get; private set; } = Task.CompletedTask;

    public void Add(string data)
    {
        if (!string.IsNullOrEmpty(data)) Add(Encoding.UTF8.GetBytes(data));
    }

    public void Add(byte[] data)
    {
        if (data.Length == 0) return;
        lock (_gate)
        {
            if (_closed) return;
            _pending.AddRange(data);
            if (_pumping) return;
            _pumping = true;
        }
        Idle = Pump();
    }

    /// <summary>Drops what waits and sends nothing more (the session ended).</summary>
    public void Close()
    {
        lock (_gate)
        {
            _closed = true;
            _pending.Clear();
        }
    }

    private async Task Pump()
    {
        try
        {
            await _delay(_coalesce).ConfigureAwait(true);
            while (true)
            {
                byte[] batch;
                lock (_gate)
                {
                    if (_closed || _pending.Count == 0) { _pumping = false; return; }
                    var n = Math.Min(MaxBytes, _pending.Count);
                    batch = _pending.GetRange(0, n).ToArray();
                    _pending.RemoveRange(0, n);
                }
                try { await _send(batch).ConfigureAwait(true); }
                catch (Exception e)
                {
                    lock (_gate) _pending.Clear();
                    Failed?.Invoke(e);
                }
            }
        }
        catch (Exception)
        {
            lock (_gate) { _pumping = false; _pending.Clear(); }
        }
    }
}
