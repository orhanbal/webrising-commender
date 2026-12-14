using System.Text.Json;

namespace Wecommander.Center.Core;

/// <summary>
/// An approval request in plain words (the Basit view, the tray flyout):
/// one sentence for what the AI wants, why (when the request says), what
/// will happen and what to watch out for. The exact technical request stays
/// one click away ("Teknik ayrıntılar"); the decision itself is the same
/// approval call as everywhere else.
/// </summary>
public sealed record PlainApproval(string Title, string? Reason, string WhatHappens, string? Caution, string Technical);

public static class ApprovalPlain
{
    /// <summary>The note under the buttons: saying no is always safe.</summary>
    public static string SafeNote => L.T("Emin değilsen “Hayır” de; hiçbir şey değişmez.");

    /// <summary>Plain words for <paramref name="item"/>, which runs on <paramref name="place"/> (a device or SSH server name).</summary>
    public static PlainApproval Describe(ApprovalRequest item, string place)
    {
        var action = item.Action;
        var kind = item.ActionKind;
        var summary = item.Summary;
        var technical = summary.Length > 0 ? $"{kind}\n{summary}" : kind;
        var reason = Text(action, "reason") ?? Text(action, "why");
        var (title, what, caution) = Words(kind, action, place, summary);
        return new PlainApproval(title, reason, what, caution, technical);
    }

    private static string? Text(JsonElement action, string key) =>
        action.ValueKind == JsonValueKind.Object && action.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String
            && v.GetString() is { } s && !string.IsNullOrWhiteSpace(s) ? s.Trim() : null;

    private static bool Flag(JsonElement action, string key) =>
        action.ValueKind == JsonValueKind.Object && action.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.True;

    private static string? Number(JsonElement action, string key) =>
        action.ValueKind == JsonValueKind.Object && action.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetRawText() : null;

    /// <summary>Long paths and names are shortened so the sentence stays readable (the full text is in the details).</summary>
    private static string Short(string text) => text.Length > 80 ? "…" + text[^79..] : text;

    private static (string Title, string What, string? Caution) Words(string kind, JsonElement action, string place, string summary)
    {
        var path = Text(action, "path");
        switch (kind)
        {
            case "process_exec":
            case "task_start":
                return (L.F("{0} üzerinde bir komut çalıştırmak istiyor", place),
                    L.T("Bilgisayarda bir komut çalışacak. Tam olarak ne yaptığını “Teknik ayrıntılar”da görebilirsin."),
                    L.T("Komutlar dosyaları değiştirebilir ya da silebilir. Ne yaptığını bilmiyorsan “Hayır” de."));
            case "terminal_input":
                return (L.F("{0} üzerindeki terminale bir şey yazmak istiyor", place),
                    L.T("Açık terminale bir satır yazılacak; bu bir komut çalıştırabilir."),
                    L.T("Komutlar dosyaları değiştirebilir ya da silebilir. Ne yaptığını bilmiyorsan “Hayır” de."));
            case "terminal_start":
                return (L.F("{0} üzerinde bir terminal açmak istiyor", place),
                    L.T("Yapay zekâ için bir komut satırı açılacak. Tek başına hiçbir şeyi değiştirmez."), null);
            case "terminal_stop":
                return (L.F("{0} üzerindeki bir terminali kapatmak istiyor", place),
                    L.T("Terminal kapanacak; içinde çalışan iş durur."), null);
            case "task_cancel":
                return (L.F("{0} üzerindeki bir arka plan işini durdurmak istiyor", place),
                    L.T("Çalışan iş durdurulacak; yarım kalabilir."), null);
            case "process_kill":
            case "server_process_signal":
            {
                var name = Text(action, "name") ?? (Number(action, "pid") is { } pid ? L.F("süreç {0}", pid) : L.T("bir program"));
                return (L.F("{0} üzerinde çalışan bir programı kapatmak istiyor", place),
                    L.F("{0} kapanacak.", Short(name)),
                    L.T("Programda kaydedilmemiş bir iş varsa kaybolabilir."));
            }
            case "fs_delete":
                return (Flag(action, "recursive")
                        ? L.F("{0} üzerinde bir klasörü içindekilerle birlikte silmek istiyor", place)
                        : L.F("{0} üzerinde bir dosyayı silmek istiyor", place),
                    L.F("{0} silinecek.", Short(path ?? summary)),
                    L.T("Silinen dosyayı geri getirmek zor olabilir."));
            case "fs_move":
            {
                var from = Text(action, "source") ?? summary;
                var to = Text(action, "destination") ?? "";
                return (L.F("{0} üzerinde bir dosyayı taşımak istiyor", place),
                    to.Length > 0 ? L.F("{0} şuraya taşınacak: {1}", Short(from), Short(to)) : L.F("{0} taşınacak.", Short(from)),
                    L.T("Bu dosyayı kullanan programlar onu eski yerinde bulamaz."));
            }
            case "fs_write":
            case "fs_append":
            case "fs_replace":
            case "fs_undo":
            case "xlsx_write_cells":
                return (L.F("{0} üzerinde bir dosyayı değiştirmek istiyor", place),
                    L.F("{0} dosyasının içeriği değişecek.", Short(path ?? summary)),
                    L.T("Dosyanın şimdiki içeriği değişir."));
            case "fs_mkdir":
                return (L.F("{0} üzerinde yeni bir klasör oluşturmak istiyor", place),
                    L.F("{0} oluşturulacak.", Short(path ?? summary)), null);
            case "server_cleanup_run":
                return (L.F("{0} üzerinde yer açmak istiyor", place),
                    L.T("Gereksiz dosyalar (eski günlükler, önbellek, geçici dosyalar) silinecek."),
                    L.T("Silinen dosyalar geri gelmez."));
            case "service_action":
            case "docker_container_action":
            case "server_restart_owner":
                return Service(kind, action, place);
            case "machine_power":
                return Text(action, "action") == "shutdown"
                    ? (L.F("{0} bilgisayarını kapatmak istiyor", place),
                        L.T("Bilgisayar kapanacak; biri yeniden açana kadar ona erişilemez."),
                        L.T("Bilgisayarda açık olan her şey kapanır."))
                    : (L.F("{0} bilgisayarını yeniden başlatmak istiyor", place),
                        L.T("Bilgisayar kapanıp yeniden açılacak; birkaç dakika erişilemez."),
                        L.T("Bilgisayarda açık olan her şey kapanır."));
            case "scheduled_task_create":
                return (L.F("{0} üzerinde zamanlanmış bir iş eklemek istiyor", place),
                    L.T("Belirli zamanlarda kendiliğinden çalışacak bir iş eklenecek."),
                    L.T("Eklenen iş, sen kaldırana kadar her seferinde çalışır."));
            case "scheduled_task_update":
                return (L.F("{0} üzerinde zamanlanmış bir işi değiştirmek istiyor", place),
                    L.T("Kendiliğinden çalışan bir işin ne zaman ya da ne yaptığı değişecek."), null);
            case "scheduled_task_delete":
                return (L.F("{0} üzerinde zamanlanmış bir işi silmek istiyor", place),
                    L.T("Kendiliğinden çalışan bir iş kaldırılacak; artık çalışmaz."), null);
            case "scheduled_task_run_now":
                return (L.F("{0} üzerinde zamanlanmış bir işi şimdi çalıştırmak istiyor", place),
                    L.T("Zamanlanmış iş beklemeden bir kez çalışacak."), null);
            default:
                return (L.F("{0} üzerinde bir işlem yapmak istiyor", place),
                    L.F("Yapay zekâ “{0}” işlemini yapacak. Ayrıntılar “Teknik ayrıntılar”da.", Texts.KindLabel(kind)),
                    L.T("Ne olacağından emin değilsen “Hayır” de."));
        }
    }

    /// <summary>A service, container or a server's program: start, stop or restart.</summary>
    private static (string, string, string?) Service(string kind, JsonElement action, string place)
    {
        var name = Short(Text(action, "unit") ?? Text(action, "container") ?? Text(action, "id") ?? L.T("bir hizmet"));
        var verb = kind == "server_restart_owner" ? "restart" : Text(action, "action") ?? "";
        return verb switch
        {
            "restart" or "reload" => (L.F("{0} üzerinde bir hizmeti yeniden başlatmak istiyor", place),
                L.F("{0} birkaç saniye kapanıp yeniden açılacak. Dosyalarına dokunulmaz.", name),
                L.F("Bu sırada {0} kısa bir süre çalışmaz; ona bağlı site ya da program hata gösterebilir.", name)),
            "stop" or "disable" => (L.F("{0} üzerinde bir hizmeti durdurmak istiyor", place),
                L.F("{0} duracak ve yeniden başlatılana kadar çalışmayacak.", name),
                L.T("Ona bağlı siteler ya da programlar çalışmayabilir.")),
            "start" or "enable" => (L.F("{0} üzerinde bir hizmeti başlatmak istiyor", place),
                L.F("{0} çalışmaya başlayacak.", name), null),
            _ => (L.F("{0} üzerinde bir hizmeti değiştirmek istiyor", place),
                L.F("{0} üzerinde bir değişiklik yapılacak.", name),
                L.T("Ne olacağından emin değilsen “Hayır” de.")),
        };
    }
}
