using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Wecommander.Center.Core;

// Dosyalar screen: an agent device's allowed folders, or a shared SSH
// server's home and "/", over the gateway (GET {base}/files[?path=],
// GET|PUT …/files/content, POST …/files/mkdir|move|delete, where {base} is
// DeviceSubject.BasePath). The window is App/DeviceFilesWindow.cs; reading
// the replies, order, paths and the texts are here and tested.

public enum DeviceFileKind { Directory, File, Other }

/// <summary>One entry of a folder. <paramref name="Size"/> is bytes, null when not known.</summary>
public sealed record DeviceFileItem(string Name, string Path, DeviceFileKind Kind, ulong? Size)
{
    public bool IsDirectory => Kind == DeviceFileKind.Directory;
}

/// <summary>The device's allowed folders (the start screen) and whether it lets files be changed.</summary>
public sealed record DeviceFileRoots(IReadOnlyList<string> Roots, bool FileWrites);

/// <summary>A folder's entries as the device listed them.</summary>
public sealed record DeviceFileListing(string Path, IReadOnlyList<DeviceFileItem> Items);

/// <summary>An opened file. <paramref name="Encoding"/> is "utf8" (text) or "base64" (anything else).</summary>
public sealed record DeviceFileContent(string Encoding, string Content, ulong? Size, string? Sha256)
{
    public bool IsText => string.Equals(Encoding, "utf8", StringComparison.OrdinalIgnoreCase);

    /// <summary>The file's bytes as read (for İndir).</summary>
    public byte[] Bytes()
    {
        if (IsText) return System.Text.Encoding.UTF8.GetBytes(Content);
        try { return Convert.FromBase64String(Content); }
        catch (FormatException) { return []; }
    }
}

public static class DeviceFiles
{
    // ---- replies ----

    /// <summary>The allowed folders; null when the reply has no <c>roots</c> list.</summary>
    public static DeviceFileRoots? ParseRoots(JsonNode? node)
    {
        if (node is not JsonObject o || o["roots"] is not JsonArray roots) return null;
        var list = roots.Select(Text).Where(r => !string.IsNullOrWhiteSpace(r)).Select(r => r!).Distinct(StringComparer.Ordinal).ToList();
        return new DeviceFileRoots(list, o["fileWrites"] is JsonValue v && v.GetValueKind() == JsonValueKind.True);
    }

    /// <summary>A folder's entries; an entry without a name or path is left out. Null when there is no <c>items</c> list.</summary>
    public static DeviceFileListing? ParseListing(JsonNode? node, string requested)
    {
        if (node is not JsonObject o || o["items"] is not JsonArray items) return null;
        var path = Text(o["path"]) is { Length: > 0 } p ? p : requested;
        var list = new List<DeviceFileItem>(items.Count);
        foreach (var entry in items)
        {
            if (entry is not JsonObject e) continue;
            var name = Text(e["name"]);
            var full = Text(e["path"]);
            if (string.IsNullOrEmpty(name) && string.IsNullOrEmpty(full)) continue;
            if (string.IsNullOrEmpty(name)) name = LastPart(full!);
            if (string.IsNullOrEmpty(full)) full = Join(path, name);
            var kind = Text(e["type"]) switch
            {
                "directory" or "dir" => DeviceFileKind.Directory,
                "file" => DeviceFileKind.File,
                _ => DeviceFileKind.Other,
            };
            var size = e["size"] is JsonValue s && s.GetValueKind() == JsonValueKind.Number && s.TryGetValue<double>(out var d) && d >= 0 ? (ulong)d : (ulong?)null;
            list.Add(new DeviceFileItem(name, full, kind, size));
        }
        return new DeviceFileListing(path, Sort(list));
    }

    /// <summary>An opened file; null when the reply has no <c>content</c>.</summary>
    public static DeviceFileContent? ParseContent(JsonNode? node)
    {
        if (node is not JsonObject o || Text(o["content"]) is not { } content) return null;
        var encoding = Text(o["encoding"]) is { Length: > 0 } e ? e : "utf8";
        var size = o["size"] is JsonValue s && s.GetValueKind() == JsonValueKind.Number && s.TryGetValue<double>(out var d) && d >= 0 ? (ulong)d : (ulong?)null;
        var sha = Text(o["sha256"]);
        return new DeviceFileContent(encoding, content, size, string.IsNullOrWhiteSpace(sha) ? null : sha.ToLowerInvariant());
    }

    private static string? Text(JsonNode? node) =>
        node is JsonValue v && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : null;

    /// <summary>Folders first, then by name (case-insensitive).</summary>
    public static List<DeviceFileItem> Sort(IEnumerable<DeviceFileItem> items) =>
        items.OrderBy(i => i.IsDirectory ? 0 : 1)
            .ThenBy(i => i.Name, StringComparer.OrdinalIgnoreCase)
            .ThenBy(i => i.Name, StringComparer.Ordinal)
            .ToList();

    // ---- paths ----

    /// <summary>The device's separator for a path: "\" when it has "\" and no "/", else "/".</summary>
    public static char Separator(string path) => path.Contains('\\') && !path.Contains('/') ? '\\' : '/';

    /// <summary>A name in a folder, with the folder's separator.</summary>
    public static string Join(string folder, string name)
    {
        var sep = Separator(folder);
        name = name.Trim().TrimStart('/', '\\');
        return folder.EndsWith('/') || folder.EndsWith('\\') ? folder + name : folder + sep + name;
    }

    /// <summary>The last part of a Windows or Unix path ("C:\" and "/" stay as they are).</summary>
    public static string LastPart(string path)
    {
        var cut = path.TrimEnd('/', '\\');
        if (cut.Length == 0) return path;
        var i = cut.LastIndexOfAny(['/', '\\']);
        return i >= 0 ? cut[(i + 1)..] : cut;
    }

    private static bool WindowsStyle(string path) => Separator(path) == '\\' || (path.Length >= 2 && path[1] == ':');

    /// <summary>A path without its trailing separators, keeping "/" and "C:\".</summary>
    private static string Trim(string path)
    {
        var cut = path.TrimEnd('/', '\\');
        if (cut.Length == 0) return path.Length > 0 ? path[..1] : path;
        if (cut.Length == 2 && cut[1] == ':') return cut + (path.Length > 2 ? path[2].ToString() : "\\");
        return cut;
    }

    private static StringComparison Compare(string path) =>
        WindowsStyle(path) ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;

    public static bool Same(string a, string b) => string.Equals(Trim(a), Trim(b), Compare(b));

    /// <summary>Whether <paramref name="path"/> is <paramref name="root"/> or inside it.</summary>
    public static bool IsWithin(string path, string root)
    {
        if (Same(path, root)) return true;
        var r = Trim(root);
        var head = r.EndsWith('/') || r.EndsWith('\\') ? r : r + Separator(root);
        var p = Separator(root) == '\\' ? path.Replace('/', '\\') : path;
        return p.StartsWith(head, Compare(root));
    }

    /// <summary>The allowed folder <paramref name="path"/> is in (the longest one); null when none.</summary>
    public static string? RootOf(string path, IEnumerable<string> roots) =>
        roots.Where(r => IsWithin(path, r)).OrderByDescending(r => Trim(r).Length).FirstOrDefault();

    /// <summary>
    /// The folder above <paramref name="path"/>, never above <paramref name="root"/>
    /// (the agent refuses that). Null at the root itself: "Yukarı" goes back to the
    /// list of allowed folders.
    /// </summary>
    public static string? Parent(string path, string root)
    {
        if (Same(path, root) || !IsWithin(path, root)) return null;
        var cut = Trim(path);
        var i = cut.LastIndexOfAny(['/', '\\']);
        if (i < 0) return root;
        var parent = i == 0 ? cut[..1] : cut[..i];
        if (parent.Length == 2 && parent[1] == ':') parent += cut[i];
        return IsWithin(parent, root) && !Same(parent, root) ? parent : root;
    }

    /// <summary>The path line under the title: the root as written, then each folder below it.</summary>
    public static List<(string Label, string Path)> Crumbs(string path, string root)
    {
        var list = new List<(string, string)> { (root, root) };
        if (Same(path, root) || !IsWithin(path, root)) return list;
        var rest = Trim(path)[Trim(root).Length..].TrimStart('/', '\\');
        var at = root;
        foreach (var part in rest.Split(new[] { '/', '\\' }, StringSplitOptions.RemoveEmptyEntries))
        {
            at = Join(at, part);
            list.Add((part, at));
        }
        return list;
    }

    /// <summary>Why a new name cannot be used; null when it can.</summary>
    public static string? NameError(string? name)
    {
        var n = (name ?? "").Trim();
        if (n.Length == 0) return L.T("Bir ad yazın.");
        if (n is "." or ".." || n.IndexOfAny(['/', '\\', '\0']) >= 0) return L.T("Ad / veya \\ içeremez.");
        return null;
    }

    // ---- saving ----

    /// <summary>The line ending a text uses: "\r\n" when it has any, else "\n".</summary>
    public static string LineEnding(string text) => text.Contains("\r\n", StringComparison.Ordinal) ? "\r\n" : "\n";

    /// <summary>
    /// The editor's text with the file's own line endings (the editor writes
    /// "\r"): what Kaydet sends and what "changed" compares.
    /// </summary>
    public static string ForSave(string editorText, string lineEnding)
    {
        var lf = editorText.Replace("\r\n", "\n", StringComparison.Ordinal).Replace('\r', '\n');
        return lineEnding == "\n" ? lf : lf.Replace("\n", lineEnding, StringComparison.Ordinal);
    }

    /// <summary>Whether the editor's text differs from the opened file's.</summary>
    public static bool Changed(string editorText, string original) =>
        !string.Equals(ForSave(editorText, LineEnding(original)), original, StringComparison.Ordinal);

    /// <summary>Lower-case hex SHA-256: the saved bytes' hash is the next save's expectedSha256.</summary>
    public static string Sha256(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();

    /// <summary>The PUT body; <paramref name="expectedSha256"/> is left out for a new file.</summary>
    public static JsonObject WriteBody(string path, byte[] bytes, string? expectedSha256)
    {
        var body = new JsonObject { ["path"] = path, ["contentBase64"] = Convert.ToBase64String(bytes) };
        if (!string.IsNullOrWhiteSpace(expectedSha256)) body["expectedSha256"] = expectedSha256;
        return body;
    }

    /// <summary>Largest file the screen opens on an agent device (the agent refuses bigger ones).</summary>
    public const ulong MaxOpenBytes = 2 * 1024 * 1024;

    /// <summary>Largest file read or saved on an SSH server (the gateway answers 413 file_too_large above it).</summary>
    public const ulong SshMaxOpenBytes = 1024 * 1024;

    /// <summary>The subject's limit: 1 MiB on an SSH server, 2 MiB on a device.</summary>
    public static ulong MaxBytesFor(DeviceSubject? subject) => subject is { IsSsh: true } ? SshMaxOpenBytes : MaxOpenBytes;

    /// <summary>Whether a listed file is known to be over the subject's limit (opening it would be refused).</summary>
    public static bool TooLargeToOpen(DeviceFileItem item, DeviceSubject? subject) =>
        !item.IsDirectory && item.Size is { } size && size > MaxBytesFor(subject);

    // ---- texts ----

    /// <summary>"web-01 · Dosyalar".</summary>
    public static string Title(string deviceName) => $"{deviceName} · {L.T("Dosyalar")}";

    public static string Size(DeviceFileItem item) =>
        item.IsDirectory ? "" : item.Size is { } b ? Sizes.Bytes(b) : "—";

    /// <summary>"12 öğe".</summary>
    public static string Count(int count) => L.F("{0} öğe", count);

    public static string ConfirmDelete(DeviceFileItem item) => item.IsDirectory
        ? L.F("{0} klasörü ve içindekiler silinsin mi?", item.Name)
        : L.F("{0} silinsin mi?", item.Name);

    public static string WritesOff => L.T("Bu cihazda dosya yazma kapalı.");

    /// <summary>The line when files cannot be changed: a server shared read-only says so, a device that its file writes are off.</summary>
    public static string WritesOffFor(DeviceSubject? subject) => subject is { IsSsh: true } ? DeviceSubject.ReadOnlyNote : WritesOff;

    /// <summary>"Dosya çok büyük; en çok 1 MB açılabilir."</summary>
    public static string TooLarge(DeviceSubject? subject) => L.F("Dosya çok büyük; en çok {0} açılabilir.", Sizes.Bytes(MaxBytesFor(subject)));
    public static string NotText => L.T("Bu dosya metin değil.");
    public static string ChangedSinceRead => L.T("Dosya siz açtıktan sonra değişti. Yeniden açıp tekrar deneyin.");

    /// <summary>
    /// A failure as one line, never empty: an SSH server's own failures first
    /// (its computer offline, shared read-only, not found), a file over the
    /// limit (413), then the device's own text for a 422.
    /// </summary>
    public static string Error(Exception e, DeviceSubject? subject = null) => e switch
    {
        _ when DeviceSubject.SshErrorText(e, subject?.IsSsh ?? false) is { } ssh => ssh,
        GatewayException { Status: 413 } => TooLarge(subject),
        GatewayException { Code: "file_too_large" } g when string.IsNullOrWhiteSpace(g.ServerMessage) => TooLarge(subject),
        GatewayException g when Mentions(g, "file_changed_since_read") => ChangedSinceRead,
        _ => DeviceWorkspace.Error(e),
    };

    private static bool Mentions(GatewayException g, string word) =>
        g.Code.Contains(word, StringComparison.OrdinalIgnoreCase)
        || (g.ServerMessage?.Contains(word, StringComparison.OrdinalIgnoreCase) ?? false);
}

/// <summary>Failure texts shared by the Terminal and Dosyalar screens.</summary>
public static class DeviceWorkspace
{
    /// <summary>
    /// 409: "Cihaz çevrimdışı."; 403: "Bu işlem için yönetici yetkisi gerekir.";
    /// otherwise the server's <c>message</c>, else its <c>error</c>.
    /// </summary>
    public static string Error(Exception e) => e switch
    {
        GatewayException { Code: "device_offline" } or GatewayException { Status: 409 } => L.T("Cihaz çevrimdışı."),
        GatewayException { Status: 403 } => L.T("Bu işlem için yönetici yetkisi gerekir."),
        GatewayException { Code: "device_not_found" } => L.T("Cihaz bulunamadı."),
        GatewayException g when !string.IsNullOrWhiteSpace(g.ServerMessage) => g.ServerMessage!,
        GatewayException { Status: 422 } g when !string.IsNullOrWhiteSpace(g.Code) => g.Code,
        _ when !string.IsNullOrWhiteSpace(e.Message) => e.Message,
        _ => L.T("Sunucudan beklenmeyen yanıt."),
    };
}
