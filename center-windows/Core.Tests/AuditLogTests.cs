using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Wecommander.Center.Core;
using Xunit;

public class AuditLogTests
{
    private static readonly TimeZoneInfo Istanbul = TimeZoneInfo.CreateCustomTimeZone("tr", TimeSpan.FromHours(3), "tr", "tr");
    private static readonly DateOnly Today = new(2026, 12, 9);

    private static AuditItem Item(long id, string? deviceId = "d1d2d3d4-0000-4000-8000-000000000001", string? deviceName = "web-1", string createdAt = "2026-12-08T10:00:00.000Z") => new()
    {
        Id = id.ToString(), Actor = "ai:claude", DeviceId = deviceId, DeviceName = deviceName, Tool = "process_exec",
        Risk = "high", Outcome = "approved", Detail = "ls -la \"/var/www\"", Via = null, CreatedAt = createdAt,
    };

    [Theory]
    [InlineData("web-1", "web-1")]
    [InlineData("a/b\\c:d*e?f\"g<h>i|j", "a-b-c-d-e-f-g-h-i-j")]
    [InlineData("  ..sunucu..  ", "sunucu")]
    [InlineData("tab\there\n", "tab-here-")]
    [InlineData("", "Cihaz")]
    [InlineData(" . . ", "Cihaz")]
    [InlineData(null, "Cihaz")]
    public void SanitizesDeviceNamesForFolders(string? name, string expected) =>
        Assert.Equal(expected, AuditLog.SanitizeFolder(name));

    [Fact]
    public void CapsFolderNamesAt80Characters()
    {
        Assert.Equal(80, AuditLog.SanitizeFolder(new string('x', 200)).Length);
        Assert.Equal(new string('x', 79), AuditLog.SanitizeFolder(new string('x', 79) + ". tail"));
    }

    [Fact]
    public void PicksTheDeviceFolder()
    {
        Assert.Equal("web-1", AuditLog.DeviceFolder(Item(1)));
        Assert.Equal("Hesap", AuditLog.DeviceFolder(Item(1, deviceId: null, deviceName: null)));
        Assert.Equal("Silinmiş cihaz d1d2d3d4", AuditLog.DeviceFolder(Item(1, deviceName: null)));
    }

    [Fact]
    public void FilePathUsesTheLocalDateOfTheItem()
    {
        // 22:30 UTC is already the next day in Istanbul (UTC+3).
        Assert.Equal(Path.Combine("web-1", "2026-12-09 ai-operations.jsonl"), AuditLog.RelativePath(Item(1, createdAt: "2026-12-08T22:30:00Z"), Istanbul, Today));
        Assert.Equal(Path.Combine("web-1", "2026-12-08 ai-operations.jsonl"), AuditLog.RelativePath(Item(1, createdAt: "2026-12-08T20:59:00Z"), Istanbul, Today));
        Assert.Equal(Path.Combine("web-1", "2026-12-09 ai-operations.jsonl"), AuditLog.RelativePath(Item(1, createdAt: "garbage"), Istanbul, Today));
    }

    [Fact]
    public void WritesOneJsonLineWithTheFieldsInOrder()
    {
        var item = Item(42, deviceName: "Ofis bilgisayarı");
        var line = AuditLog.Line(item);
        Assert.DoesNotContain("\n", line);
        Assert.Equal(
            "{\"time\":\"2026-12-08T10:00:00.000Z\",\"id\":\"42\",\"device\":\"Ofis bilgisayarı\",\"deviceId\":\"d1d2d3d4-0000-4000-8000-000000000001\",\"tool\":\"process_exec\",\"risk\":\"high\",\"outcome\":\"approved\",\"actor\":\"ai:claude\",\"via\":null,\"detail\":\"ls -la \\\"/var/www\\\"\"}",
            line);
        var parsed = JsonNode.Parse(line)!;
        Assert.Equal("ls -la \"/var/www\"", parsed["detail"]!.GetValue<string>());
        Assert.Null(parsed["via"]);
    }

    [Fact]
    public void RetentionDeletesOnlyOldDatedLogFiles()
    {
        var names = new[]
        {
            "2026-09-09 ai-operations.jsonl",  // exactly 91 days old
            "2026-09-10 ai-operations.jsonl",  // 90 days: kept
            "2026-12-09 ai-operations.jsonl",
            "2020-01-01 ai-operations.jsonl.bak",
            "notes 2020-01-01 ai-operations.jsonl",
            "2020-01-01 AI-operations.jsonl",
            "2020-13-01 ai-operations.jsonl",
            "readme.txt",
        };
        Assert.Equal(["2026-09-09 ai-operations.jsonl"], AuditLog.Expired(names, Today, 90).ToArray());
        Assert.Empty(AuditLog.Expired(names, Today, 0));
        Assert.Equal(2, AuditLog.Expired(names, Today, 30).Count());
    }

    [Fact]
    public void PruneTouchesOnlyLogFilesInDeviceFolders()
    {
        var root = Path.Combine(Path.GetTempPath(), "wc-audit-" + Guid.NewGuid().ToString("N"));
        try
        {
            Directory.CreateDirectory(Path.Combine(root, "web-1"));
            File.WriteAllText(Path.Combine(root, "web-1", "2025-01-01 ai-operations.jsonl"), "{}\n");
            File.WriteAllText(Path.Combine(root, "web-1", "2026-12-08 ai-operations.jsonl"), "{}\n");
            File.WriteAllText(Path.Combine(root, "web-1", "own.txt"), "x");
            File.WriteAllText(Path.Combine(root, "2025-01-01 ai-operations.jsonl"), "top level: not a device folder");
            Assert.Equal(1, AuditLog.Prune(root, Today, 90));
            Assert.False(File.Exists(Path.Combine(root, "web-1", "2025-01-01 ai-operations.jsonl")));
            Assert.True(File.Exists(Path.Combine(root, "web-1", "2026-12-08 ai-operations.jsonl")));
            Assert.True(File.Exists(Path.Combine(root, "web-1", "own.txt")));
            Assert.True(File.Exists(Path.Combine(root, "2025-01-01 ai-operations.jsonl")));
        }
        finally { Directory.Delete(root, true); }
    }

    [Fact]
    public void AppendStopsTheCursorAtTheLastWrittenItem()
    {
        var items = new[] { Item(5, deviceName: "a"), Item(6, deviceName: "a"), Item(7, deviceName: "b"), Item(8, deviceName: "a") };
        var writes = new List<(string Path, string Text)>();
        var (cursor, written, error) = AuditLog.Append(items, 4, TimeZoneInfo.Utc, Today, (p, t) =>
        {
            if (p.StartsWith("b", StringComparison.Ordinal)) throw new IOException("disk gone");
            writes.Add((p, t));
        });
        Assert.Equal(6, cursor);
        Assert.Equal(2, written);
        Assert.IsType<IOException>(error);
        Assert.Single(writes);
        Assert.Equal(2, writes[0].Text.Split('\n', StringSplitOptions.RemoveEmptyEntries).Length);
        Assert.EndsWith("\n", writes[0].Text);
    }

    [Fact]
    public void CursorKeyIsPerServerAndWorkspace()
    {
        Assert.Equal(AuditLog.CursorKey("https://WECOMMANDER.app/", "o1"), AuditLog.CursorKey("https://wecommander.app", "o1"));
        Assert.NotEqual(AuditLog.CursorKey("https://wecommander.app", "o1"), AuditLog.CursorKey("https://wecommander.app", "o2"));
        Assert.NotEqual(AuditLog.CursorKey("https://a.example", "o1"), AuditLog.CursorKey("https://b.example", "o1"));
        Assert.Equal(AuditLog.CenterCursorKey("https://wecommander.app", "c1"), AuditLog.KeyFor("https://wecommander.app/", "c1", null));
        Assert.Equal(AuditLog.CursorKey("https://wecommander.app", "o1"), AuditLog.KeyFor("https://wecommander.app", "c1", "o1"));
    }

    [Fact]
    public void LoadsTheWorkspaceCursorAndMigratesTheCentersOne()
    {
        const string S = "https://wecommander.app";
        var cursors = new Dictionary<string, long> { [AuditLog.CenterCursorKey(S, "c1")] = 40, [AuditLog.CursorKey(S, "o2")] = 70 };
        Assert.Equal(40, AuditLog.LoadCursor(cursors, S, "c1", null));
        Assert.Equal(40, AuditLog.LoadCursor(cursors, S, "c1", "o1"));  // migrated from the center's cursor
        Assert.Equal(70, AuditLog.LoadCursor(cursors, S, "c9", "o2"));  // a new center of the same workspace keeps its place
        Assert.Equal(0, AuditLog.LoadCursor(cursors, S, "c9", "o3"));
    }

    private static AuditFeed Feed(bool more, params AuditItem[] items) => new() { Items = [.. items], More = more, RetentionDays = 90 };
    private static AuditFeed OrgFeed(string org, bool more, params AuditItem[] items) => new() { Items = [.. items], More = more, RetentionDays = 90, OrganizationId = org };

    /// <summary>A round with cursors kept in a dictionary keyed by workspace (null: not known).</summary>
    private sealed class Store
    {
        public Dictionary<string, long> Cursors { get; } = [];
        public List<(string? Org, long Cursor)> Saved { get; } = [];
        public List<string> Orgs { get; } = [];
        public long Load(string? org) => Cursors.GetValueOrDefault(org ?? "", 0);
        public void Save(string? org, long c) { Cursors[org ?? ""] = c; Saved.Add((org, c)); }
    }

    private static Task<AuditRunResult> Run(Func<long, Task<AuditFeed>> fetch, Store store, Action<string, string> append, string? org = null) =>
        AuditLogEngine.RunOnceAsync(fetch, org, store.Load, store.Save, store.Orgs.Add, append, TimeZoneInfo.Utc, Today);

    [Fact]
    public async Task EngineFollowsMoreAndSavesTheCursorAfterEachPage()
    {
        var pages = new Queue<AuditFeed>([Feed(true, Item(1), Item(2)), Feed(false, Item(3))]);
        var asked = new List<long>();
        var store = new Store();
        var lines = new StringBuilder();
        var result = await Run(after => { asked.Add(after); return Task.FromResult(pages.Dequeue()); }, store, (_, t) => lines.Append(t));
        Assert.Equal([0L, 2L], asked);
        Assert.Equal([2L, 3L], store.Saved.Select(x => x.Cursor));
        Assert.Equal(3, result.Cursor);
        Assert.Equal(3, result.Written);
        Assert.Null(result.Error);
        Assert.Equal(3, lines.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries).Length);
    }

    [Fact]
    public async Task EngineKeepsTheCursorWhenTheFolderCannotBeWritten()
    {
        var store = new Store();
        store.Cursors[""] = 9;
        var result = await Run(_ => Task.FromResult(Feed(false, Item(10), Item(11))), store, (_, _) => throw new DirectoryNotFoundException("klasör bulunamadı"));
        Assert.Equal(9, result.Cursor);
        Assert.Empty(store.Saved);
        Assert.Equal(0, result.Written);
        Assert.False(result.Forbidden);
        Assert.Equal("Klasöre yazılamadı: klasör bulunamadı. Bağlantı gelince kaldığı yerden devam eder.", result.Error);
    }

    [Fact]
    public async Task EngineStopsOnForbidden()
    {
        var result = await Run(_ => throw new GatewayException(GatewayErrorKind.Http, 403, "forbidden", "x"), new Store(), (_, _) => { });
        Assert.True(result.Forbidden);
        Assert.Equal("Kayıt için yönetici ya da sahip rolü gerekir.", result.Error);
    }

    [Fact]
    public async Task ANewSignInOfTheSameWorkspaceDoesNotCopyTheBacklogAgain()
    {
        // The workspace o1 was already copied up to 100 (under any center). The
        // new center does not know the workspace yet: its first page (from 0) is
        // not written; the workspace's cursor is loaded and the feed asked again.
        var store = new Store();
        store.Cursors["o1"] = 100;
        var asked = new List<long>();
        var lines = new StringBuilder();
        var result = await Run(after =>
        {
            asked.Add(after);
            return Task.FromResult(after == 0 ? OrgFeed("o1", true, Item(1), Item(2)) : OrgFeed("o1", false, Item(101)));
        }, store, (_, t) => lines.Append(t));
        Assert.Equal([0L, 100L], asked);
        Assert.Equal(["o1"], store.Orgs);
        Assert.Equal([("o1", 101L)], store.Saved);
        Assert.Equal(1, result.Written);
        Assert.Equal("o1", result.OrganizationId);
        Assert.Contains("\"id\":\"101\"", lines.ToString());
        Assert.DoesNotContain("\"id\":\"1\"", lines.ToString());
    }

    [Fact]
    public async Task AKnownWorkspaceIsNotFetchedTwice()
    {
        var store = new Store();
        store.Cursors["o1"] = 5;
        var asked = new List<long>();
        var result = await Run(after => { asked.Add(after); return Task.FromResult(OrgFeed("o1", false, Item(6))); }, store, (_, _) => { }, org: "o1");
        Assert.Equal([5L], asked);
        Assert.Empty(store.Orgs);
        Assert.Equal([("o1", 6L)], store.Saved);
        Assert.Equal(1, result.Written);
    }

    [Fact]
    public async Task FirstRoundKeepsThePageWhenTheWorkspaceStartsAtTheSameCursor()
    {
        // Nothing copied yet anywhere: the workspace starts at 0 like the first request, so the page is written without a refetch.
        var store = new Store();
        var asked = new List<long>();
        var result = await Run(after => { asked.Add(after); return Task.FromResult(OrgFeed("o1", false, Item(1), Item(2))); }, store, (_, _) => { });
        Assert.Equal([0L], asked);
        Assert.Equal(["o1"], store.Orgs);
        Assert.Equal([("o1", 2L)], store.Saved);
        Assert.Equal(2, result.Written);
    }

    [Fact]
    public async Task WritesRealFilesUnderTheChosenFolder()
    {
        var root = Path.Combine(Path.GetTempPath(), "wc-audit-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            await Run(_ => Task.FromResult(Feed(false, Item(1), Item(2, deviceId: null, deviceName: null))), new Store(), (p, t) => AuditLog.AppendToFolder(root, p, t));
            var bytes = File.ReadAllBytes(Path.Combine(root, "web-1", "2026-12-08 ai-operations.jsonl"));
            Assert.NotEqual(0xEF, bytes[0]); // no BOM
            Assert.True(File.Exists(Path.Combine(root, "Hesap", "2026-12-08 ai-operations.jsonl")));
            Assert.Throws<DirectoryNotFoundException>(() => AuditLog.AppendToFolder(Path.Combine(root, "missing"), "x.jsonl", "{}\n"));
        }
        finally { Directory.Delete(root, true); }
    }

    [Fact]
    public async Task GatewayReadsTheFeed()
    {
        var handler = new Handler("""{"items":[{"id":"123","actor":"ai","device_id":null,"device_name":null,"tool":"fs_delete","risk":"high","outcome":"denied","detail":"rm","via":null,"created_at":"2026-12-08T10:00:00.000Z"}],"more":true,"retentionDays":90,"organizationId":"o1"}""");
        var g = new GatewayClient(new HttpClient(handler), "https://wecommander.app/");
        var feed = await g.AuditFeedAsync("tok", 122);
        Assert.Equal("https://wecommander.app/api/audit/feed?after=122&limit=1000", handler.Url);
        Assert.Equal("Bearer tok", handler.Auth);
        Assert.True(feed.More);
        Assert.Equal(90, feed.RetentionDays);
        Assert.Equal("o1", feed.OrganizationId);
        Assert.Equal("123", Assert.Single(feed.Items).Id);
        Assert.Null(feed.Items[0].DeviceId);
    }

    private sealed class Handler(string json) : HttpMessageHandler
    {
        public string? Url { get; private set; }
        public string? Auth { get; private set; }
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Url = request.RequestUri!.ToString();
            Auth = request.Headers.Authorization?.ToString();
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(json, Encoding.UTF8, "application/json") });
        }
    }
}
