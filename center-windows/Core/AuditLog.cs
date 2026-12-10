using System.Globalization;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Wecommander.Center.Core;

/// <summary>One entry of the workspace's AI operation (audit) trail, as GET /api/audit/feed returns it.</summary>
public sealed class AuditItem
{
    /// <summary>A bigint on the server, sent as a string.</summary>
    [JsonPropertyName("id")] public string Id { get; set; } = "";
    [JsonPropertyName("actor")] public string Actor { get; set; } = "";
    [JsonPropertyName("device_id")] public string? DeviceId { get; set; }
    [JsonPropertyName("device_name")] public string? DeviceName { get; set; }
    [JsonPropertyName("tool")] public string Tool { get; set; } = "";
    [JsonPropertyName("risk")] public string Risk { get; set; } = "";
    [JsonPropertyName("outcome")] public string Outcome { get; set; } = "";
    [JsonPropertyName("detail")] public string Detail { get; set; } = "";
    [JsonPropertyName("via")] public string? Via { get; set; }
    /// <summary>ISO time, kept exactly as the server wrote it.</summary>
    [JsonPropertyName("created_at")] public string CreatedAt { get; set; } = "";
}

/// <summary>One page of the feed: oldest first; <c>More</c> while another page follows.</summary>
public sealed class AuditFeed
{
    [JsonPropertyName("items")] public List<AuditItem> Items { get; set; } = [];
    [JsonPropertyName("more")] public bool More { get; set; }
    [JsonPropertyName("retentionDays")] public int RetentionDays { get; set; }
    /// <summary>The workspace the trail belongs to (null from servers before it was sent).</summary>
    [JsonPropertyName("organizationId")] public string? OrganizationId { get; set; }
}

/// <summary>
/// The local AI operation log: the workspace's audit trail copied into a
/// folder the person chose on this computer, one JSON line per operation in
/// <c>&lt;folder&gt;/&lt;device&gt;/&lt;YYYY-MM-DD&gt; ai-operations.jsonl</c>.
/// Nothing here is sent anywhere; the server keeps only its own trail.
/// </summary>
public static class AuditLog
{
    public const string FileSuffix = " ai-operations.jsonl";
    /// <summary>How often the feed is read while the app runs.</summary>
    public static readonly TimeSpan PollEvery = TimeSpan.FromSeconds(60);
    /// <summary>The retention choices in days (0: forever).</summary>
    public static readonly int[] RetentionChoices = [0, 30, 90, 365];
    public const int DefaultRetentionDays = 90;
    /// <summary>Pages read in one round at most; the rest follows on the next round.</summary>
    public const int MaxPagesPerRound = 50;

    private static readonly Regex DatedFile = new(@"^(\d{4}-\d{2}-\d{2}) (?:ai-operations\.jsonl|izleme\.csv)$", RegexOptions.Compiled | RegexOptions.CultureInvariant);

    /// <summary>A device name as a folder name: no path or reserved characters, no leading/trailing spaces or dots, at most 80 characters.</summary>
    public static string SanitizeFolder(string? name)
    {
        var sb = new StringBuilder();
        foreach (var c in name ?? "")
            sb.Append(c is '/' or '\\' or ':' or '*' or '?' or '"' or '<' or '>' or '|' || char.IsControl(c) ? '-' : c);
        var s = sb.ToString().Trim(' ', '.');
        if (s.Length > 80) s = s[..80].TrimEnd(' ', '.');
        return s.Length == 0 ? "Cihaz" : s;
    }

    /// <summary>
    /// The device subfolder of an item. These are file names, kept the same in
    /// every interface language so a language change never splits a device's
    /// log across two folders (hence the escapes: not text for L.T).
    /// </summary>
    public static string DeviceFolder(AuditItem item)
    {
        if (item.DeviceId is null) return "Hesap";
        if (item.DeviceName is null)
            return SanitizeFolder("Silinmi\u015f cihaz " + (item.DeviceId.Length > 8 ? item.DeviceId[..8] : item.DeviceId));
        return SanitizeFolder(item.DeviceName);
    }

    public static string FileName(DateOnly date) => date.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture) + FileSuffix;

    /// <summary>The local date of an item's time (null when the time cannot be read).</summary>
    public static DateOnly? LocalDate(AuditItem item, TimeZoneInfo zone) =>
        DateTimeOffset.TryParse(item.CreatedAt, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var at)
            ? DateOnly.FromDateTime(TimeZoneInfo.ConvertTime(at, zone).DateTime)
            : null;

    /// <summary>The file an item goes to, relative to the chosen folder (device folder and file name).</summary>
    public static string RelativePath(AuditItem item, TimeZoneInfo zone, DateOnly fallback) =>
        Path.Combine(DeviceFolder(item), FileName(LocalDate(item, zone) ?? fallback));

    private static readonly JsonWriterOptions LineOptions = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping, Indented = false };

    /// <summary>One item as a JSON line (no trailing newline).</summary>
    public static string Line(AuditItem item)
    {
        using var buffer = new MemoryStream();
        using (var w = new Utf8JsonWriter(buffer, LineOptions))
        {
            w.WriteStartObject();
            w.WriteString("time", item.CreatedAt);
            w.WriteString("id", item.Id);
            w.WriteString("device", item.DeviceName);
            w.WriteString("deviceId", item.DeviceId);
            w.WriteString("tool", item.Tool);
            w.WriteString("risk", item.Risk);
            w.WriteString("outcome", item.Outcome);
            w.WriteString("actor", item.Actor);
            w.WriteString("via", item.Via);
            w.WriteString("detail", item.Detail);
            w.WriteEndObject();
        }
        return Encoding.UTF8.GetString(buffer.ToArray());
    }

    /// <summary>The id as a number for the cursor (0 when it is not one).</summary>
    public static long IdOf(AuditItem item) => long.TryParse(item.Id, NumberStyles.None, CultureInfo.InvariantCulture, out var id) ? id : 0;

    /// <summary>One server, however its URL was written (the key of the remembered workspace).</summary>
    public static string ServerKey(string server) => server.Trim().TrimEnd('/').ToLowerInvariant();

    /// <summary>
    /// Where the cursor of one workspace on one server is kept. Keyed by the
    /// workspace, not the center, so signing in again (a new center id) does
    /// not copy the backlog a second time.
    /// </summary>
    public static string CursorKey(string server, string organizationId) => ServerKey(server) + "|" + organizationId;

    /// <summary>Before the workspace is known (first round, or a server that does not send it): keyed by this center.</summary>
    public static string CenterCursorKey(string server, string centerId) => ServerKey(server) + "|center:" + centerId;

    /// <summary>The key a cursor is read and saved under: the workspace's when known, else this center's.</summary>
    public static string KeyFor(string server, string centerId, string? organizationId) =>
        string.IsNullOrEmpty(organizationId) ? CenterCursorKey(server, centerId) : CursorKey(server, organizationId);

    /// <summary>
    /// The cursor for a workspace (null: not known yet). A workspace without its
    /// own cursor takes over the one kept for this center before the workspace
    /// was known (migration), else starts at 0.
    /// </summary>
    public static long LoadCursor(IReadOnlyDictionary<string, long> cursors, string server, string centerId, string? organizationId) =>
        cursors.TryGetValue(KeyFor(server, centerId, organizationId), out var own) ? own
        : cursors.TryGetValue(CenterCursorKey(server, centerId), out var center) ? center
        : 0;

    /// <summary>
    /// Of these file names, the ones retention deletes: only names exactly
    /// <c>YYYY-MM-DD ai-operations.jsonl</c> (or the monitoring history's
    /// <c>YYYY-MM-DD izleme.csv</c>) dated more than <paramref name="days"/>
    /// days before <paramref name="today"/>. 0 days (forever) deletes nothing.
    /// </summary>
    public static IEnumerable<string> Expired(IEnumerable<string> fileNames, DateOnly today, int days)
    {
        if (days <= 0) yield break;
        var oldest = today.AddDays(-days);
        foreach (var name in fileNames)
        {
            var m = DatedFile.Match(name);
            if (m.Success && DateOnly.TryParseExact(m.Groups[1].Value, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var date) && date < oldest)
                yield return name;
        }
    }

    /// <summary>Deletes expired log files in the device subfolders of <paramref name="folder"/>; never touches any other file. Returns how many were deleted.</summary>
    public static int Prune(string folder, DateOnly today, int days)
    {
        if (days <= 0 || !Directory.Exists(folder)) return 0;
        var deleted = 0;
        foreach (var dir in Directory.EnumerateDirectories(folder))
        {
            var names = Directory.EnumerateFiles(dir).Select(Path.GetFileName).OfType<string>().ToList();
            foreach (var name in Expired(names, today, days))
            {
                try { File.Delete(Path.Combine(dir, name)); deleted++; }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
            }
        }
        return deleted;
    }

    /// <summary>
    /// Appends a page of items in id order, consecutive items for the same file
    /// in one write. Returns the id of the last item whose line was written
    /// (<paramref name="cursor"/> when none) and the error that stopped it, so
    /// the cursor never passes an item that is not on disk and never repeats one.
    /// </summary>
    public static (long Cursor, int Written, Exception? Error) Append(
        IReadOnlyList<AuditItem> items, long cursor, TimeZoneInfo zone, DateOnly fallback, Action<string, string> append)
    {
        var written = 0;
        var i = 0;
        while (i < items.Count)
        {
            var path = RelativePath(items[i], zone, fallback);
            var text = new StringBuilder();
            var j = i;
            while (j < items.Count && RelativePath(items[j], zone, fallback) == path)
            {
                text.Append(Line(items[j])).Append('\n');
                j++;
            }
            try { append(path, text.ToString()); }
            catch (Exception e) { return (cursor, written, e); }
            for (var k = i; k < j; k++) cursor = Math.Max(cursor, IdOf(items[k]));
            written += j - i;
            i = j;
        }
        return (cursor, written, null);
    }

    /// <summary>Appends text to a file under the chosen folder, which must exist (an unplugged disk or offline share is not recreated).</summary>
    public static void AppendToFolder(string folder, string relativePath, string text)
    {
        if (!Directory.Exists(folder)) throw new DirectoryNotFoundException(L.T("klasör bulunamadı"));
        var full = Path.Combine(folder, relativePath);
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        using var stream = new FileStream(full, FileMode.Append, FileAccess.Write, FileShare.Read);
        var bytes = new UTF8Encoding(false).GetBytes(text);
        stream.Write(bytes, 0, bytes.Length);
    }

    /// <summary>The suggested folder: &lt;Documents&gt;/WECOMMANDER Kayıtları (in the interface language).</summary>
    public static string DefaultFolder(string documents) => Path.Combine(documents, L.T("WECOMMANDER Kayıtları"));

    /// <summary>"Süresiz", "30 gün", ... for the retention picker.</summary>
    public static string RetentionLabel(int days) => days switch
    {
        <= 0 => L.T("Süresiz"),
        30 => L.T("30 gün"),
        90 => L.T("90 gün"),
        365 => L.T("1 yıl"),
        _ => L.F("{0} gün", days),
    };
}

/// <summary>What one round of the log engine did; <c>OrganizationId</c> is the workspace the cursor ended under.</summary>
public sealed record AuditRunResult(long Cursor, int Written, string? Error, bool Forbidden, string? OrganizationId = null);

/// <summary>
/// One round: reads the feed after the cursor, page after page while the
/// server says there is more, appends each page and saves the cursor after
/// its lines are on disk. A folder that cannot be written stops the round
/// without passing the cursor beyond what was written. When the server names
/// a different workspace than the cursor was read for, that page is not
/// written: the cursor of that workspace is loaded and the page fetched again.
/// </summary>
public static class AuditLogEngine
{
    /// <param name="organizationId">The workspace remembered for this server (null: not known yet).</param>
    /// <param name="loadCursor">The cursor for a workspace (null: not known yet).</param>
    /// <param name="saveCursor">Saves a cursor for a workspace once its lines are on disk.</param>
    /// <param name="organizationChanged">The server named a (new) workspace: remember it for this server.</param>
    public static async Task<AuditRunResult> RunOnceAsync(
        Func<long, Task<AuditFeed>> fetch,
        string? organizationId,
        Func<string?, long> loadCursor,
        Action<string?, long> saveCursor,
        Action<string> organizationChanged,
        Action<string, string> append,
        TimeZoneInfo zone,
        DateOnly today)
    {
        var total = 0;
        var org = string.IsNullOrEmpty(organizationId) ? null : organizationId;
        var cursor = loadCursor(org);
        var switches = 0;
        for (var page = 0; page < AuditLog.MaxPagesPerRound; page++)
        {
            AuditFeed feed;
            try { feed = await fetch(cursor).ConfigureAwait(false); }
            catch (GatewayException e) when (e.Status == 403)
            {
                return new AuditRunResult(cursor, total, L.T("Kayıt için yönetici ya da sahip rolü gerekir."), true, org);
            }
            catch (GatewayException e) { return new AuditRunResult(cursor, total, e.Message, false, org); }
            if (!string.IsNullOrEmpty(feed.OrganizationId) && feed.OrganizationId != org)
            {
                // Another workspace than the cursor was read for: never write this page under the wrong cursor.
                if (++switches > 2) return new AuditRunResult(cursor, total, L.T("Kayıt şu an yazılamadı; birazdan yeniden denenecek."), false, org);
                org = feed.OrganizationId;
                organizationChanged(org);
                var own = loadCursor(org);
                if (own != cursor)
                {
                    cursor = own;
                    page--; // the refetch does not count as a page
                    continue;
                }
            }
            var items = feed.Items.Where(i => AuditLog.IdOf(i) > cursor).OrderBy(AuditLog.IdOf).ToList();
            var (next, written, error) = AuditLog.Append(items, cursor, zone, today, append);
            total += written;
            if (next != cursor) { cursor = next; saveCursor(org, cursor); }
            if (error is not null)
                return new AuditRunResult(cursor, total, L.F("Klasöre yazılamadı: {0}. Bağlantı gelince kaldığı yerden devam eder.", error.Message.TrimEnd('.')), false, org);
            if (!feed.More || items.Count == 0) break;
        }
        return new AuditRunResult(cursor, total, null, false, org);
    }
}
