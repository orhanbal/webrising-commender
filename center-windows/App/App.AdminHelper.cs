using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// Yönetici yardımcısı (admin helper): the optional WECOMMANDER-Helper
/// service that does a short list of admin actions (services, scheduled
/// tasks, restart) for this computer's owner, so WECOMMANDER itself never has
/// to run as administrator. Installed and removed with one UAC prompt each
/// (the agent's "helper install / uninstall"); offered once at the first start.
/// </summary>
public partial class App
{
    private AdminHelperClient? _adminHelper;
    private bool _adminHelperOfferChecked;

    /// <summary>The pipe client; it trusts only a pipe served by the helper's exe in Program Files.</summary>
    public AdminHelperClient AdminHelperClient => _adminHelper ??= new AdminHelperClient(new PipeAdminHelperTransport(AdminHelperPipe.ServedByHelper));

    /// <summary>The last state read (settings show it at once, then read again).</summary>
    public AdminHelperStatus AdminHelperStatus { get; private set; } = AdminHelperStatus.None;

    /// <summary>The agent exe that installs the helper: the one in the app, else the installed one.</summary>
    public string? AdminHelperAgentExe => AdminHelper.InstallerExe(_embedded.AgentExe,
        new AgentControl(new ProcessRunner(), "").AgentExe, File.Exists);

    public static string? CurrentUserSid
    {
        get { try { return WindowsIdentity.GetCurrent().User?.Value; } catch (Exception) { return null; } }
    }

    /// <summary>This device's id in the agent's pairing, to tell whether a device screen is about this computer.</summary>
    public string? ThisDeviceId
    {
        get { try { return File.Exists(_embedded.ConfigPath) ? AdminHelper.DeviceId(File.ReadAllText(_embedded.ConfigPath)) : null; } catch (Exception) { return null; } }
    }

    public async Task<AdminHelperStatus> RefreshAdminHelperAsync()
    {
        var exe = AdminHelperAgentExe;
        try { AdminHelperStatus = await Task.Run(() => AdminHelper.StatusAsync(AdminHelperClient, new ProcessRunner(), exe)); }
        catch (Exception e) { LogCrash(e); }
        return AdminHelperStatus;
    }

    /// <summary>Installs (or removes) the helper with one UAC prompt; null when it worked, else why not.</summary>
    public async Task<string?> SetAdminHelperInstalledAsync(bool install)
    {
        var error = await AdminHelper.InstallAsync(new ProcessRunner(), AdminHelperAgentExe, CurrentUserSid, install);
        // The service needs a moment to open its pipe.
        for (var i = 0; i < 6; i++)
        {
            var status = await RefreshAdminHelperAsync();
            if (error is not null || (install ? status.State == AdminHelperState.Running : status.State == AdminHelperState.NotInstalled)) break;
            await Task.Delay(500);
        }
        if (error is null) Toast(install ? AdminHelper.InstalledText : AdminHelper.UninstalledText);
        return error;
    }

    /// <summary>
    /// Once, at a start the owner sees: when the helper is not installed and
    /// this Windows user is an administrator (also not elevated), offer it.
    /// </summary>
    private async void MaybeOfferAdminHelper()
    {
        if (_adminHelperOfferChecked || Settings.AdminHelperOfferAnswered) return;
        _adminHelperOfferChecked = true;
        try
        {
            var args = Environment.GetCommandLineArgs();
            var automated = args.Contains("--open-main") || args.Contains("--open-task-manager");
            var member = AdminHelperPipe.AdministratorsMember();
            var exe = AdminHelperAgentExe;
            if (!AdminHelper.ShouldOffer(false, AdminHelperState.NotInstalled, member, exe is not null, automated)) return;
            var status = await RefreshAdminHelperAsync();
            if (!AdminHelper.ShouldOffer(Settings.AdminHelperOfferAnswered, status.State, member, exe is not null, automated)) return;
            AdminHelperOfferWindow.Show(async accept =>
            {
                Settings.AdminHelperOfferAnswered = true;
                SaveSettings();
                if (!accept) return;
                if (await SetAdminHelperInstalledAsync(true) is { } why) Toast(why);
            });
        }
        catch (Exception e) { LogCrash(e); }
    }
}

/// <summary>Windows-only checks for the helper: the pipe's server process and the Administrators membership.</summary>
internal static class AdminHelperPipe
{
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeServerProcessId(IntPtr pipe, out uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder name, ref uint size);

    private const uint ProcessQueryLimitedInformation = 0x1000;

    /// <summary>The pipe is served by %ProgramFiles%\WECOMMANDER Helper\wecommander-agent.exe (a folder only administrators can write).</summary>
    public static bool ServedByHelper(NamedPipeClientStream pipe)
    {
        try
        {
            if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out var pid)) return false;
            var process = OpenProcess(ProcessQueryLimitedInformation, false, pid);
            if (process == IntPtr.Zero) return false;
            try
            {
                var name = new StringBuilder(1024);
                var size = (uint)name.Capacity;
                if (!QueryFullProcessImageNameW(process, 0, name, ref size)) return false;
                return AdminHelper.IsHelperExe(name.ToString(), Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles));
            }
            finally { CloseHandle(process); }
        }
        catch (Exception) { return false; }
    }

    /// <summary>BUILTIN\Administrators is in this user's token (enabled, or deny-only while UAC filters it).</summary>
    public static bool AdministratorsMember()
    {
        try
        {
            using var identity = WindowsIdentity.GetCurrent();
            return AdminHelper.AdministratorsMember(identity.Claims.Select(c => (c.Type, c.Value)));
        }
        catch (Exception) { return false; }
    }
}

/// <summary>
/// "Yönetici yardımcısı" in the settings (Dock settings panel and the main
/// window's settings page): its state, Kur / Kaldır (each one UAC prompt)
/// and one line on what it does.
/// </summary>
public static class AdminHelperSettings
{
    public static StackPanel Build()
    {
        var secondary = (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"];
        var panel = new StackPanel { Spacing = 8 };
        panel.Children.Add(new TextBlock { Text = AdminHelper.Title, Style = (Style)Application.Current.Resources["BodyStrongTextBlockStyle"] });
        panel.Children.Add(new TextBlock { Text = AdminHelper.Explanation, TextWrapping = TextWrapping.Wrap, Foreground = secondary });
        panel.Children.Add(new TextBlock { Text = AdminHelper.PresenceExplanation, TextWrapping = TextWrapping.Wrap, Foreground = secondary });
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        var state = new TextBlock { VerticalAlignment = VerticalAlignment.Center, MinWidth = 110 };
        var busy = new ProgressRing { Width = 16, Height = 16, IsActive = false };
        var install = new Button { Content = AdminHelper.InstallLabel, Style = (Style)Application.Current.Resources["AccentButtonStyle"] };
        var uninstall = new Button { Content = AdminHelper.UninstallLabel };
        var error = new TextBlock { TextWrapping = TextWrapping.Wrap, Foreground = new SolidColorBrush(Microsoft.UI.Colors.IndianRed), Visibility = Visibility.Collapsed };
        foreach (var e in new UIElement[] { state, install, uninstall, busy }) row.Children.Add(e);
        panel.Children.Add(row);
        panel.Children.Add(error);

        void Render(AdminHelperStatus status)
        {
            state.Text = AdminHelper.StateText(status.State) + (status.Version is { Length: > 0 } v ? " · " + v : "");
            var canInstall = App.Current.AdminHelperAgentExe is not null;
            install.Visibility = status.State == AdminHelperState.NotInstalled ? Visibility.Visible : Visibility.Collapsed;
            install.IsEnabled = canInstall && !busy.IsActive;
            uninstall.Visibility = status.State == AdminHelperState.NotInstalled ? Visibility.Collapsed : Visibility.Visible;
            uninstall.IsEnabled = canInstall && !busy.IsActive;
            if (!canInstall) { error.Text = AdminHelper.NoAgentText; error.Visibility = Visibility.Visible; }
        }

        async Task Change(bool on)
        {
            busy.IsActive = true;
            error.Visibility = Visibility.Collapsed;
            Render(App.Current.AdminHelperStatus);
            string? why;
            try { why = await App.Current.SetAdminHelperInstalledAsync(on); }
            catch (Exception e) { App.LogCrash(e); why = e.Message; }
            busy.IsActive = false;
            if (on)
            {
                App.Current.Settings.AdminHelperOfferAnswered = true;
                App.Current.SaveSettings();
            }
            Render(App.Current.AdminHelperStatus);
            if (why is not null) { error.Text = why; error.Visibility = Visibility.Visible; }
        }

        install.Click += async (_, _) => await Change(true);
        uninstall.Click += async (_, _) => await Change(false);
        Render(App.Current.AdminHelperStatus);
        panel.Loaded += async (_, _) =>
        {
            busy.IsActive = true;
            var status = await App.Current.RefreshAdminHelperAsync();
            busy.IsActive = false;
            Render(status);
        };
        return panel;
    }
}
