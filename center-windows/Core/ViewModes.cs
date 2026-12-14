namespace Wecommander.Center.Core;

/// <summary>
/// The main window's two views. Basit (simple): Ana sayfa, Cihazlarım,
/// Alarmlar, Onaylar, Yapay zekâ and the other tools folded under "Gelişmiş
/// araçlar", in plain words. Uzman (expert): every tool in the menu.
/// </summary>
public static class ViewModes
{
    public const string Simple = "simple";
    public const string Expert = "expert";

    /// <summary>A known view, or null.</summary>
    public static string? Parse(string? value) => value?.Trim().ToLowerInvariant() switch
    {
        Simple or "basit" => Simple,
        Expert or "uzman" => Expert,
        _ => null,
    };

    /// <summary>
    /// The view to use from now on: the saved one when there is one; otherwise
    /// Basit for a new install and Uzman for an install that already had
    /// settings or a sign-in (its owner knows the full menu).
    /// </summary>
    public static string Initial(string? saved, bool settingsExisted, bool signedIn) =>
        Parse(saved) ?? (settingsExisted || signedIn ? Expert : Simple);

    /// <summary>The view shown: <paramref name="forced"/> (WECOMMANDER_VIEW, for CI) wins over the saved one.</summary>
    public static string Effective(string? forced, string? saved) => Parse(forced) ?? Parse(saved) ?? Expert;

    /// <summary>The page the main window opens on: Ana sayfa in Basit, Sunucular in Uzman.</summary>
    public static string StartPage(string mode) => mode == Simple ? "home" : "hosts";
}
