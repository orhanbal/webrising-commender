namespace Wecommander.Center.Core;

/// <summary>
/// The "WECOMMANDER Center" value under HKCU\...\CurrentVersion\Run: the
/// command a zip copy registers to start at sign-in. A copy that was deleted
/// or moved leaves it behind, pointing at a file that no longer exists.
/// </summary>
public static class AutostartEntry
{
    /// <summary>The program in a Run command: <c>"C:\path\app.exe" --hidden</c> or an unquoted path.</summary>
    public static string? TargetPath(string? command)
    {
        if (string.IsNullOrWhiteSpace(command)) return null;
        var text = command.Trim();
        if (text.StartsWith('"'))
        {
            var end = text.IndexOf('"', 1);
            return end > 1 ? text[1..end] : null;
        }
        var exe = text.IndexOf(".exe", StringComparison.OrdinalIgnoreCase);
        return exe > 0 ? text[..(exe + 4)] : text.Split(' ', 2)[0];
    }

    /// <summary>Whether the entry points at a program that is gone (and so should be removed).</summary>
    public static bool IsStale(string? command, Func<string, bool> exists)
    {
        var path = TargetPath(command);
        return path is not null && !exists(path);
    }
}
