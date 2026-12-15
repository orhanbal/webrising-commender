using System.Globalization;

namespace Wecommander.Center.Core;

/// <summary>How a line on Ana sayfa looks: fine (green), needs a look (amber), a problem (red) or neutral (grey).</summary>
public enum StatusTone { Ok, Warning, Error, Neutral }

/// <summary>
/// Ana sayfa (the Basit view's home) in plain words: the greeting, each
/// device's state ("Açık ve sağlıklı", "Kapalı · 3 gün önce"), and the most
/// important open alert as a sentence anyone understands.
/// </summary>
public static class HomeStatus
{
    /// <summary>"Günaydın" / "İyi günler" / "İyi akşamlar", with the person's name when known.</summary>
    public static string Greeting(DateTime localNow, string? name)
    {
        var hello = localNow.Hour switch
        {
            >= 5 and < 12 => L.T("Günaydın"),
            >= 12 and < 18 => L.T("İyi günler"),
            _ => L.T("İyi akşamlar"),
        };
        return string.IsNullOrWhiteSpace(name) ? hello : hello + ", " + name.Trim();
    }

    /// <summary>A first name from an e-mail address ("orhan.bal@x" → "Orhan"); null when there is none.</summary>
    public static string? NameFromEmail(string? email)
    {
        if (string.IsNullOrWhiteSpace(email)) return null;
        var local = email.Split('@')[0];
        var first = local.Split('.', '_', '-', '+')[0];
        if (first.Length < 2 || !first.All(char.IsLetter)) return null;
        return char.ToUpper(first[0], CultureInfo.CurrentCulture) + first[1..].ToLower(CultureInfo.CurrentCulture);
    }

    /// <summary>The open alert behind an online device's state line (critical first), or null: a click on the line opens it.</summary>
    public static AlertItem? DeviceAlert(Device device, IEnumerable<AlertItem> alerts) =>
        device.Online
            ? alerts.Where(a => a.IsOpen && string.Equals(a.DeviceId, device.Id, StringComparison.OrdinalIgnoreCase))
                .OrderByDescending(a => a.IsCritical).FirstOrDefault()
            : null;

    /// <summary>The device's state in plain words, from its presence and its open alerts.</summary>
    public static (string Text, StatusTone Tone) DeviceState(Device device, IEnumerable<AlertItem> alerts, DateTimeOffset now)
    {
        if (device.Online)
        {
            if (DeviceAlert(device, alerts) is not { } alert) return (L.T("Açık ve sağlıklı"), StatusTone.Ok);
            var tone = alert.IsCritical ? StatusTone.Error : StatusTone.Warning;
            return (alert.Rule switch
            {
                "disk_full" => L.T("Açık · diski dolmak üzere"),
                "memory_high" => L.T("Açık · belleği dolmak üzere"),
                "cpu_high" => L.T("Açık · çok yoğun çalışıyor"),
                "service_failed" => L.T("Açık · bir hizmeti durdu"),
                "container_down" => L.T("Açık · bir konteyneri durdu"),
                "gpu_temp_high" or "cpu_temp_high" => L.T("Açık · çok ısındı"),
                _ => L.T("Açık · bir sorun var"),
            }, tone);
        }
        if (DevicePresence.IsBooted(device)) return (DevicePresence.Label, StatusTone.Neutral);
        return device.LastSeenAt is { } seen
            ? (L.F("Kapalı · {0}", FleetView.Ago(seen, now)), StatusTone.Neutral)
            : (L.T("Kapalı"), StatusTone.Neutral);
    }

    /// <summary>The open alert to show first on Ana sayfa (critical first, then newest), or null.</summary>
    public static AlertItem? MostImportant(IEnumerable<AlertItem> alerts, DateTimeOffset now) =>
        Alerts.Order(alerts.Where(a => a.IsOpen), now).FirstOrDefault();

    private static string Percent(double? value) =>
        value is { } v && !double.IsNaN(v) ? Math.Round(v, MidpointRounding.AwayFromZero).ToString("0", CultureInfo.InvariantCulture) : "?";

    /// <summary>The alert as a sentence: what is wrong and why it matters.</summary>
    public static string AlertSentence(AlertItem item) => item.Rule switch
    {
        "disk_full" => L.F("{0} bilgisayarının diski neredeyse dolu (%{1}). Dolarsa üzerindeki programlar çalışmayı durdurabilir.", item.Name, Percent(item.Value)),
        "memory_high" => L.F("{0} bilgisayarının belleği neredeyse dolu (%{1}). Programlar yavaşlayabilir ya da kapanabilir.", item.Name, Percent(item.Value)),
        "cpu_high" => L.F("{0} bilgisayarı çok yoğun çalışıyor (işlemci %{1}). Her şey yavaşlayabilir.", item.Name, Percent(item.Value)),
        "offline" => L.F("{0} bilgisayarına ulaşılamıyor. Kapanmış ya da internet bağlantısı kopmuş olabilir.", item.Name),
        "service_failed" => L.F("{0} bilgisayarında bir hizmet durdu ({1}). Ona bağlı site ya da program çalışmıyor olabilir.", item.Name, item.Subject),
        "container_down" => L.F("{0} bilgisayarında bir konteyner durdu ({1}). İçindeki uygulama çalışmıyor olabilir.", item.Name, item.Subject),
        "gpu_temp_high" or "cpu_temp_high" => L.F("{0} bilgisayarı çok ısındı ({1} °C). Yavaşlayabilir ya da kendini kapatabilir.", item.Name, Percent(item.Value)),
        "endpoint_down" => L.F("{0} adresine ulaşılamıyor. Ziyaretçiler siteyi açamıyor olabilir.", item.Name),
        "endpoint_slow" => L.F("{0} adresi çok yavaş yanıt veriyor.", item.Name),
        "tls_expiry" => L.F("{0} adresinin güvenlik sertifikası bitiyor ya da bitti. Ziyaretçiler uyarı görebilir.", item.Name),
        _ => item.Name + ": " + Alerts.RuleText(item),
    };
}
