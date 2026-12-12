using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

/// <summary>Dosyalar screen: replies, order, paths, saving and the gateway calls.</summary>
public class DeviceFilesTests
{
    private const string DeviceId = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";

    [Fact]
    public void ReadsTheAllowedFolders()
    {
        var roots = DeviceFiles.ParseRoots(JsonNode.Parse("""{"path":null,"roots":["/srv","C:\\data","/srv",""],"fileWrites":true}"""))!;
        Assert.Equal(["/srv", "C:\\data"], roots.Roots);
        Assert.True(roots.FileWrites);
        Assert.False(DeviceFiles.ParseRoots(JsonNode.Parse("""{"roots":[]}"""))!.FileWrites);
        Assert.Null(DeviceFiles.ParseRoots(JsonNode.Parse("{}")));
    }

    [Fact]
    public void ListsFoldersFirstThenByNameIgnoringCase()
    {
        var listing = DeviceFiles.ParseListing(JsonNode.Parse("""
        {"path":"/srv","items":[
          {"name":"b.txt","path":"/srv/b.txt","type":"file","size":12},
          {"name":"Zeta","path":"/srv/Zeta","type":"directory"},
          {"name":"A.txt","path":"/srv/A.txt","type":"file","size":null},
          {"name":"alpha","path":"/srv/alpha","type":"directory","size":4096},
          {"name":"link","type":"other"},
          {"type":"file"}
        ]}
        """), "/srv")!;
        Assert.Equal("/srv", listing.Path);
        Assert.Equal(["alpha", "Zeta", "A.txt", "b.txt", "link"], listing.Items.Select(i => i.Name));
        Assert.Equal("/srv/link", listing.Items[4].Path);
        Assert.Equal(DeviceFileKind.Other, listing.Items[4].Kind);
        Assert.Equal(12UL, listing.Items[3].Size);
        Assert.Null(listing.Items[2].Size);
        Assert.Equal("—", DeviceFiles.Size(listing.Items[2]));
        Assert.Equal("", DeviceFiles.Size(listing.Items[0]));
        Assert.Null(DeviceFiles.ParseListing(JsonNode.Parse("{}"), "/srv"));
    }

    [Fact]
    public void ReadsAnOpenedFile()
    {
        var text = DeviceFiles.ParseContent(JsonNode.Parse("""{"encoding":"utf8","content":"hi\n","size":3,"sha256":"ABC"}"""))!;
        Assert.True(text.IsText);
        Assert.Equal("abc", text.Sha256);
        Assert.Equal("hi\n"u8.ToArray(), text.Bytes());
        var binary = DeviceFiles.ParseContent(JsonNode.Parse("""{"encoding":"base64","content":"AAEC","size":3}"""))!;
        Assert.False(binary.IsText);
        Assert.Equal(new byte[] { 0, 1, 2 }, binary.Bytes());
        Assert.Null(DeviceFiles.ParseContent(JsonNode.Parse("""{"encoding":"utf8"}""")));
    }

    [Fact]
    public void JoinsWithTheFoldersOwnSeparator()
    {
        Assert.Equal('\\', DeviceFiles.Separator(@"C:\Users\me"));
        Assert.Equal('/', DeviceFiles.Separator("/home/me"));
        Assert.Equal('/', DeviceFiles.Separator("C:/mixed\\path"));
        Assert.Equal(@"C:\Users\me\new", DeviceFiles.Join(@"C:\Users\me", "new"));
        Assert.Equal(@"C:\new", DeviceFiles.Join(@"C:\", "new"));
        Assert.Equal("/home/me/new", DeviceFiles.Join("/home/me", " new "));
        Assert.Equal("/new", DeviceFiles.Join("/", "new"));
    }

    [Fact]
    public void UpStopsAtTheAllowedFolder()
    {
        Assert.Null(DeviceFiles.Parent("/srv/app", "/srv/app"));
        Assert.Null(DeviceFiles.Parent("/srv/app/", "/srv/app"));
        Assert.Equal("/srv/app", DeviceFiles.Parent("/srv/app/logs", "/srv/app"));
        Assert.Equal("/srv/app/logs", DeviceFiles.Parent("/srv/app/logs/old", "/srv/app"));
        Assert.Equal("/", DeviceFiles.Parent("/home", "/"));
        Assert.Equal(@"C:\", DeviceFiles.Parent(@"C:\Users", @"C:\"));
        Assert.Equal(@"C:\data", DeviceFiles.Parent(@"c:\DATA\x", @"C:\data"));
        // Outside the root: nothing to go up to.
        Assert.Null(DeviceFiles.Parent("/etc", "/srv"));
        Assert.False(DeviceFiles.IsWithin("/srv/application", "/srv/app"));
        Assert.True(DeviceFiles.IsWithin("/srv/app/x", "/srv/app/"));
        Assert.Equal("/srv/app", DeviceFiles.RootOf("/srv/app/x", ["/srv", "/srv/app"]));
        Assert.Null(DeviceFiles.RootOf("/etc", ["/srv"]));
    }

    [Fact]
    public void ThePathLineStartsAtTheRoot()
    {
        Assert.Equal([("/srv", "/srv"), ("app", "/srv/app"), ("logs", "/srv/app/logs")], DeviceFiles.Crumbs("/srv/app/logs", "/srv"));
        Assert.Equal([(@"C:\", @"C:\"), ("Users", @"C:\Users")], DeviceFiles.Crumbs(@"C:\Users", @"C:\"));
        Assert.Single(DeviceFiles.Crumbs("/srv", "/srv"));
    }

    [Fact]
    public void NamesCannotLeaveTheFolder()
    {
        Assert.Null(DeviceFiles.NameError("notes.txt"));
        Assert.NotNull(DeviceFiles.NameError("  "));
        Assert.NotNull(DeviceFiles.NameError("a/b"));
        Assert.NotNull(DeviceFiles.NameError(@"a\b"));
        Assert.NotNull(DeviceFiles.NameError(".."));
    }

    [Fact]
    public void SavingKeepsTheFilesLineEndings()
    {
        // The editor writes "\r" for every line break.
        Assert.Equal("a\nb\n", DeviceFiles.ForSave("a\rb\r", "\n"));
        Assert.Equal("a\r\nb", DeviceFiles.ForSave("a\rb", "\r\n"));
        Assert.Equal("a\r\nb", DeviceFiles.ForSave("a\r\nb", "\r\n"));
        Assert.Equal("\r\n", DeviceFiles.LineEnding("x\r\ny"));
        Assert.Equal("\n", DeviceFiles.LineEnding("x\ny"));
        Assert.False(DeviceFiles.Changed("a\rb", "a\nb"));
        Assert.False(DeviceFiles.Changed("a\rb", "a\r\nb"));
        Assert.True(DeviceFiles.Changed("a\rc", "a\nb"));
        Assert.Equal("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824", DeviceFiles.Sha256("hello"u8.ToArray()));
        var body = DeviceFiles.WriteBody("/a", "hi"u8.ToArray(), null);
        Assert.False(body.ContainsKey("expectedSha256"));
        Assert.Equal("aGk=", (string?)body["contentBase64"]);
    }

    [Fact]
    public void TextsSayWhatHappened()
    {
        Assert.Equal("Cihaz çevrimdışı.", DeviceFiles.Error(new GatewayException(GatewayErrorKind.Http, 409, "device_offline", "x")));
        Assert.Equal("Bu işlem için yönetici yetkisi gerekir.", DeviceFiles.Error(new GatewayException(GatewayErrorKind.Http, 403, "forbidden", "x")));
        Assert.Equal(DeviceFiles.ChangedSinceRead, DeviceFiles.Error(new GatewayException(GatewayErrorKind.Http, 422, "fs_write failed: file_changed_since_read", "x")));
        Assert.Equal("path is outside the allowed roots", DeviceFiles.Error(new GatewayException(GatewayErrorKind.Http, 422, "path is outside the allowed roots", "x")));
        Assert.Equal("Too big", DeviceFiles.Error(new GatewayException(GatewayErrorKind.Http, 422, "file_too_large", "x", "Too big")));
        Assert.Equal("logs klasörü ve içindekiler silinsin mi?", DeviceFiles.ConfirmDelete(new DeviceFileItem("logs", "/logs", DeviceFileKind.Directory, null)));
        Assert.Equal("a.txt silinsin mi?", DeviceFiles.ConfirmDelete(new DeviceFileItem("a.txt", "/a.txt", DeviceFileKind.File, 1)));
        Assert.Equal("web-01 · Dosyalar", DeviceFiles.Title("web-01"));
    }

    private sealed class FakeHandler(Func<HttpRequestMessage, (HttpStatusCode, string)> respond) : HttpMessageHandler
    {
        public List<(HttpMethod Method, string Url, string? Body)> Calls { get; } = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var body = request.Content is null ? null : await request.Content.ReadAsStringAsync(ct);
            Calls.Add((request.Method, request.RequestUri!.AbsoluteUri, body));
            var (status, json) = respond(request);
            return new HttpResponseMessage(status) { Content = new StringContent(json, Encoding.UTF8, "application/json") };
        }
    }

    [Fact]
    public async Task CallsTheGatewayRoutes()
    {
        var handler = new FakeHandler(r => r.RequestUri!.AbsolutePath switch
        {
            var p when p.EndsWith("/files") && r.RequestUri.Query.Length == 0 => (HttpStatusCode.OK, """{"path":null,"roots":["/srv"],"fileWrites":true}"""),
            var p when p.EndsWith("/files") => (HttpStatusCode.OK, """{"path":"/srv/a b","items":[{"name":"x","path":"/srv/a b/x","type":"file","size":1}]}"""),
            var p when p.EndsWith("/content") && r.Method == HttpMethod.Get => (HttpStatusCode.OK, """{"encoding":"utf8","content":"x","size":1,"sha256":"aa"}"""),
            _ => (HttpStatusCode.OK, """{"ok":true}"""),
        });
        var gateway = new GatewayClient(new HttpClient(handler), "https://wecommander.app/");
        var roots = await gateway.DeviceFileRootsAsync("tok", DeviceId);
        Assert.Equal(["/srv"], roots.Roots);
        var listing = await gateway.DeviceFilesAsync("tok", DeviceId, "/srv/a b");
        Assert.Single(listing.Items);
        var content = await gateway.DeviceFileReadAsync("tok", DeviceId, "/srv/a b/x");
        Assert.Equal("aa", content.Sha256);
        var sha = await gateway.DeviceFileWriteAsync("tok", DeviceId, "/srv/a b/x", "hello"u8.ToArray(), "aa");
        Assert.Equal(DeviceFiles.Sha256("hello"u8.ToArray()), sha);
        await gateway.DeviceFileMkdirAsync("tok", DeviceId, "/srv/new");
        await gateway.DeviceFileMoveAsync("tok", DeviceId, "/srv/a", "/srv/b");
        await gateway.DeviceFileDeleteAsync("tok", DeviceId, "/srv/b", recursive: true);

        var dev = $"https://wecommander.app/api/devices/{DeviceId}";
        Assert.Equal($"{dev}/files", handler.Calls[0].Url);
        Assert.Equal($"{dev}/files?path=%2Fsrv%2Fa%20b", handler.Calls[1].Url);
        Assert.Equal($"{dev}/files/content?path=%2Fsrv%2Fa%20b%2Fx", handler.Calls[2].Url);
        Assert.Equal(HttpMethod.Put, handler.Calls[3].Method);
        Assert.Equal("""{"path":"/srv/a b/x","contentBase64":"aGVsbG8=","expectedSha256":"aa"}""", handler.Calls[3].Body);
        Assert.Equal((HttpMethod.Post, $"{dev}/files/mkdir", """{"path":"/srv/new"}"""), handler.Calls[4]);
        Assert.Equal((HttpMethod.Post, $"{dev}/files/move", """{"source":"/srv/a","destination":"/srv/b"}"""), handler.Calls[5]);
        Assert.Equal((HttpMethod.Post, $"{dev}/files/delete", """{"path":"/srv/b","recursive":true}"""), handler.Calls[6]);
    }

    [Fact]
    public async Task FailuresCarryTheDevicesText()
    {
        var gateway = new GatewayClient(new HttpClient(new FakeHandler(r => r.Method == HttpMethod.Put
            ? (HttpStatusCode.UnprocessableEntity, """{"ok":false,"error":"file_changed_since_read: the file changed"}""")
            : (HttpStatusCode.Conflict, """{"error":"device_offline"}"""))), "https://wecommander.app");
        var stale = await Assert.ThrowsAsync<GatewayException>(() => gateway.DeviceFileWriteAsync("tok", DeviceId, "/a", [1], "aa"));
        Assert.Equal(DeviceFiles.ChangedSinceRead, DeviceFiles.Error(stale));
        var offline = await Assert.ThrowsAsync<GatewayException>(() => gateway.DeviceFileRootsAsync("tok", DeviceId));
        Assert.Equal("Cihaz çevrimdışı.", DeviceFiles.Error(offline));
        var soft = new GatewayClient(new HttpClient(new FakeHandler(_ => (HttpStatusCode.OK, """{"ok":false,"error":"denied"}"""))), "https://wecommander.app");
        var denied = await Assert.ThrowsAsync<GatewayException>(() => soft.DeviceFileMkdirAsync("tok", DeviceId, "/x"));
        Assert.Equal("denied", DeviceFiles.Error(denied));
    }
}
