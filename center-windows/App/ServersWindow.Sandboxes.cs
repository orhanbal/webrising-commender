using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// "Test ortamları" in the main window's menu: every device of the workspace
/// with its sandboxes (Linux, Windows and macOS devices, or any whose agent reports the sandbox
/// service), and a Yönet button that opens the device's Test ortamları window
/// (DeviceSandboxesWindow) where they are created, started and deleted.
/// </summary>
public sealed partial class ServersWindow
{
    private int _sandboxesVisit;

    /// <summary>From the Dock, the tray or a link: the Test ortamları page.</summary>
    public void OpenSandboxes() => Navigate("sandboxes");

    private bool OnSandboxesPage(int visit) =>
        visit == _sandboxesVisit && (_nav.SelectedItem as NavigationViewItem)?.Tag as string == "sandboxes";

    private async Task ShowSandboxesPage()
    {
        var visit = ++_sandboxesVisit;
        var title = DeviceSandboxes.MenuText;
        var subtitle = DeviceSandboxes.PageSubtitle;
        var refresh = ActionButton(L.T("Yenile"), IconName.Refresh, () => _ = ShowSandboxesPage());
        if (App.Current.Credentials() is not { } creds)
        {
            var signedOut = new TextBlock { Text = DeviceSandboxes.PageSignedOut, TextWrapping = TextWrapping.Wrap, Foreground = Secondary };
            SetPage(Page(title, subtitle, signedOut, ActionButton(L.T("Oturum aç…"), IconName.SignIn, () => Navigate("signin"), accent: true)));
            return;
        }
        SetPage(Page(title, subtitle, new ProgressRing { IsActive = true, Width = 32, Height = 32, HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Top }));

        var devices = App.Current.Devices.Where(d => d.RevokedAt is null)
            .OrderBy(d => DeviceSandboxes.PageStateFor(d.Platform, d.Capabilities, d.Online))
            .ThenBy(d => d.Name, StringComparer.CurrentCultureIgnoreCase)
            .ToList();
        // Every ready device is read at once; one that fails shows its error on its own card.
        var reads = devices
            .Where(d => DeviceSandboxes.PageStateFor(d.Platform, d.Capabilities, d.Online) == DeviceSandboxes.PageState.Ready)
            .ToDictionary(d => d.Id, d => ReadSandboxes(creds, d.Id));
        try { await Task.WhenAll(reads.Values); } catch (Exception) { /* each card shows its own error */ }
        if (!OnSandboxesPage(visit)) return;

        var list = new StackPanel { Spacing = 10 };
        SandboxQuota? quota = null;
        foreach (var r in reads.Values)
            if (r.IsCompletedSuccessfully && r.Result.List?.Quota is { } q) { quota = q; break; }
        if (quota is { } quotaNow)
        {
            var line = new StackPanel { Spacing = 6 };
            line.Children.Add(new TextBlock { Text = DeviceSandboxes.QuotaText(quotaNow), TextWrapping = TextWrapping.Wrap, FontWeight = FontWeights.SemiBold });
            line.Children.Add(new ProgressBar { Maximum = 1, Value = quotaNow.Fraction, MaxWidth = 420, HorizontalAlignment = HorizontalAlignment.Left });
            list.Children.Add(CenterUi.Card(line));
        }
        if (devices.Count == 0)
            list.Children.Add(new TextBlock { Text = DeviceSandboxes.PageNoDevices, TextWrapping = TextWrapping.Wrap, Foreground = Secondary });
        foreach (var d in devices)
            list.Children.Add(SandboxDeviceCard(d, reads.TryGetValue(d.Id, out var read) ? read : null));
        SetPage(Page(title, subtitle, new ScrollViewer { Content = list }, refresh));
    }

    private sealed record SandboxRead(SandboxList? List, string? Error);

    private static async Task<SandboxRead> ReadSandboxes((GatewayClient Gateway, string Token) creds, string deviceId)
    {
        try { return new SandboxRead(await creds.Gateway.SandboxesAsync(creds.Token, deviceId), null); }
        catch (Exception e) { return new SandboxRead(null, DeviceSandboxes.ErrorText(e)); }
    }

    private UIElement SandboxDeviceCard(Device d, Task<SandboxRead>? read)
    {
        var state = DeviceSandboxes.PageStateFor(d.Platform, d.Capabilities, d.Online);
        var body = new StackPanel { Spacing = 8 };
        var head = new Grid { ColumnSpacing = 12 };
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var names = new StackPanel { Spacing = 2 };
        names.Children.Add(new TextBlock { Text = d.Name, FontWeight = FontWeights.SemiBold, TextTrimming = TextTrimming.CharacterEllipsis });
        names.Children.Add(new TextBlock { Text = AgentDevices.PlatformName(d.Platform), Foreground = Secondary, FontSize = 12 });
        head.Children.Add(names);
        if (state == DeviceSandboxes.PageState.Ready)
        {
            var id = d.Id;
            var name = d.Name;
            var platform = d.Platform;
            var manage = ActionButton(DeviceSandboxes.PageManage, IconName.Sandbox, () =>
            {
                try { DeviceSandboxesWindow.OpenFor(id, name, platform); }
                catch (Exception e) { App.LogCrash(e); }
            }, accent: true);
            Grid.SetColumn(manage, 1);
            head.Children.Add(manage);
        }
        body.Children.Add(head);

        string? note = state switch
        {
            DeviceSandboxes.PageState.NotSupported => DeviceSandboxes.PageNotSupported,
            DeviceSandboxes.PageState.Offline => DeviceSandboxes.PageOffline,
            _ => null,
        };
        if (read is { IsCompletedSuccessfully: true } done)
        {
            var r = done.Result;
            if (r.Error is { } error) note = error;
            else if (r.List is { Enabled: false }) note = DeviceSandboxes.PageNotEnabled;
            else if (r.List is { } l)
            {
                note = DeviceSandboxes.PageCount(l.Sandboxes.Count);
                foreach (var s in l.Sandboxes.OrderBy(s => s.Name, StringComparer.CurrentCultureIgnoreCase))
                    body.Children.Add(new TextBlock
                    {
                        Text = "• " + s.Name + " · " + DeviceSandboxes.ImageText(s.Image) + " · " + DeviceSandboxes.StateText(s.State),
                        TextWrapping = TextWrapping.Wrap,
                    });
            }
        }
        if (note is not null)
            body.Children.Insert(1, new TextBlock { Text = note, Foreground = Secondary, TextWrapping = TextWrapping.Wrap, FontSize = 13 });
        return CenterUi.Card(body);
    }
}
