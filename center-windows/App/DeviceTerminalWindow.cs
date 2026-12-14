using System.Text.Json;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Wecommander.Center.Core;

namespace Wecommander.Center;

/// <summary>
/// Terminal for an agent device or a shared SSH server, in the app (never the
/// web panel): a shell started over the gateway (POST {base}/terminal, base
/// /api/devices/{id} or /api/ssh-targets/{target_id}), its output read
/// by polling into the same xterm.js surface as the SSH terminals
/// (TerminalSurface), keystrokes sent in order through TerminalInputQueue, the
/// size sent when the window changes (debounced) and the shell stopped when
/// the window closes. One window per device or server. An SSH server shared
/// read-only gets no shell (the window says so); an SSH server's shell runs
/// as its SSH user through the person's computer. The poll pace, the queue
/// and the replies are Core/DeviceTerminal.cs.
/// </summary>
public sealed class DeviceTerminalWindow : Window
{
    private static readonly Dictionary<string, DeviceTerminalWindow> OpenWindows = new(StringComparer.OrdinalIgnoreCase);
    /// <summary>Device terminal windows now open (an automatic update waits while any is).</summary>
    public static int OpenCount => OpenWindows.Count;

    /// <summary>Opens the device's Terminal window (a second call brings it forward).</summary>
    public static void OpenFor(string deviceId, string deviceName) => OpenFor(DeviceSubject.Device(deviceId, deviceName));

    /// <summary>Opens the Terminal window of a device or an SSH server (a second call brings it forward).</summary>
    public static void OpenFor(DeviceSubject subject)
    {
        if (!OpenWindows.TryGetValue(subject.Key, out var window))
        {
            window = new DeviceTerminalWindow(subject);
            OpenWindows[subject.Key] = window;
        }
        window.AppWindow.Show();
        window.Activate();
    }

    private DeviceSubject _subject;
    private readonly WebView2 _view = new();
    private readonly InfoBar _info = new() { IsClosable = true, IsOpen = false, Margin = new Thickness(12, 8, 12, 8) };
    private readonly Button _restart = new();
    private readonly DispatcherQueueTimer _resizeTimer;
    private readonly List<string> _pending = [];
    private TerminalInputQueue? _queue;
    private TerminalPollPacer _pacer = new(DateTimeOffset.UtcNow);
    private TaskCompletionSource _wake = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private string? _sessionId;
    private int _cols = 100, _rows = 30, _generation;
    private bool _ready, _starting, _closed, _presetKnown;

    private DeviceTerminalWindow(DeviceSubject subject)
    {
        _subject = subject;
        _presetKnown = !subject.IsSsh;
        Title = DeviceTerminal.Title(subject.Name);
        SystemBackdrop = new MicaBackdrop();
        AppWindow.Resize(new Windows.Graphics.SizeInt32(1000, 640));
        try { AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "icon.ico")); } catch (Exception) { }

        var root = new Grid();
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        _restart.Content = L.T("Yeniden başlat");
        _restart.Click += (_, _) => Guard(Restart);
        _info.ActionButton = _restart;
        root.Children.Add(_info);
        Grid.SetRow(_view, 1);
        root.Children.Add(_view);
        Content = root;

        _resizeTimer = DispatcherQueue.CreateTimer();
        _resizeTimer.Interval = TimeSpan.FromMilliseconds(250);
        _resizeTimer.IsRepeating = false;
        _resizeTimer.Tick += (_, _) => _ = SendSize();

        Closed += (_, _) => Guard(OnClosed);
        _ = InitPage();
    }

    private static void Guard(Action action)
    {
        try { action(); }
        catch (Exception e) { App.LogCrash(e); }
    }

    private async Task InitPage()
    {
        try
        {
            await TerminalSurface.InitDeviceAsync(_view, DispatcherQueue,
                ready: (cols, rows) =>
                {
                    (_cols, _rows) = DeviceTerminal.Clamp(cols, rows);
                    _ready = true;
                    foreach (var json in _pending) Post(json);
                    _pending.Clear();
                    _ = Start();
                },
                input: Type,
                resize: (cols, rows) =>
                {
                    (_cols, _rows) = DeviceTerminal.Clamp(cols, rows);
                    _resizeTimer.Stop();
                    _resizeTimer.Start();
                });
        }
        catch (Exception e)
        {
            App.LogCrash(e);
            Show(e.Message, InfoBarSeverity.Error, restart: false);
        }
    }

    private void Post(string json)
    {
        if (_closed) return;
        if (!_ready || _view.CoreWebView2 is null) { _pending.Add(json); return; }
        try { _view.CoreWebView2.PostWebMessageAsString(json); } catch (Exception) { }
    }

    private void Show(string text, InfoBarSeverity severity, bool restart)
    {
        if (_closed) return;
        _info.Message = text;
        _info.Severity = severity;
        _restart.Visibility = restart ? Visibility.Visible : Visibility.Collapsed;
        _info.IsOpen = true;
    }

    /// <summary>Starts a shell and reads it until it ends or the window closes.</summary>
    private async Task Start()
    {
        if (_starting || _closed || _sessionId is not null) return;
        if (App.Current.Credentials() is not { } c)
        {
            Show(L.T("Önce oturum aç."), InfoBarSeverity.Error, restart: true);
            return;
        }
        _starting = true;
        var generation = ++_generation;
        try
        {
            if (!_presetKnown) await LoadPreset(c.Gateway, c.Token);
            if (_closed || generation != _generation) return;
            if (_subject.ReadOnly)
            {
                Show(DeviceSubject.ReadOnlyNote, InfoBarSeverity.Informational, restart: false);
                return;
            }
            var sid = await c.Gateway.TerminalStartAsync(c.Token, _subject, _cols, _rows);
            if (_closed || generation != _generation)
            {
                _ = Stop(sid);
                return;
            }
            _sessionId = sid;
            _info.IsOpen = false;
            var queue = new TerminalInputQueue(bytes =>
                App.Current.Credentials() is { } now
                    ? now.Gateway.TerminalInputAsync(now.Token, _subject, sid, bytes)
                    : Task.FromException(new GatewayException(GatewayErrorKind.Unauthorized, 401, "unauthorized", L.T("Önce oturum aç."))));
            queue.Failed += e => DispatcherQueue.TryEnqueue(() =>
            {
                if (generation != _generation) return;
                if (DeviceTerminal.IsSessionGone(e)) Ended(generation);
                else Show(DeviceTerminal.Error(e, _subject), InfoBarSeverity.Error, restart: false);
            });
            _queue = queue;
            _pacer = new TerminalPollPacer(DateTimeOffset.UtcNow);
            _ = Poll(generation, sid);
            _view.Focus(FocusState.Programmatic);
        }
        catch (Exception e)
        {
            if (e is not GatewayException) App.LogCrash(e);
            if (_subject.IsSsh && DeviceSubject.IsReadOnlyRefusal(e))
            {
                // Shared read-only since the card was drawn: no shell, and no Yeniden başlat.
                _subject = _subject with { ReadOnly = true };
                Show(DeviceTerminal.Error(e, _subject), InfoBarSeverity.Informational, restart: false);
            }
            else Show(DeviceTerminal.Error(e, _subject), InfoBarSeverity.Error, restart: true);
        }
        finally { _starting = false; }
    }

    /// <summary>An SSH server: whether it is shared read-only (/api/ssh-targets) before a shell is asked for.</summary>
    private async Task LoadPreset(GatewayClient gateway, string token)
    {
        try
        {
            var target = (await gateway.SshTargetsAsync(token)).FirstOrDefault(t => t.TargetId == _subject.Id);
            if (target is not null) _subject = _subject.WithPreset(target.Preset);
            _presetKnown = true;
        }
        catch (Exception e)
        {
            // Not known: the shell is asked for and the server refuses it when read-only (readonly_preset).
            if (e is not GatewayException) App.LogCrash(e);
        }
    }

    private async Task Poll(int generation, string sid)
    {
        var failing = false;
        while (!_closed && generation == _generation)
        {
            TimeSpan wait;
            if (App.Current.Credentials() is not { } c)
            {
                Show(L.T("Önce oturum aç."), InfoBarSeverity.Error, restart: false);
                wait = TerminalPollPacer.Slow;
            }
            else
            {
                try
                {
                    var chunk = await c.Gateway.TerminalReadAsync(c.Token, _subject, sid);
                    if (_closed || generation != _generation) return;
                    if (failing) { failing = false; _info.IsOpen = false; }
                    if (chunk.OutputBase64 is { } data) Post(JsonSerializer.Serialize(new { type = "output", data }));
                    wait = _pacer.Next(chunk, DateTimeOffset.UtcNow);
                }
                catch (Exception e)
                {
                    if (_closed || generation != _generation) return;
                    if (DeviceTerminal.IsSessionGone(e))
                    {
                        Ended(generation);
                        return;
                    }
                    if (e is not GatewayException) App.LogCrash(e);
                    failing = true;
                    Show(DeviceTerminal.Error(e, _subject), InfoBarSeverity.Error, restart: false);
                    wait = TerminalPollPacer.Slow;
                }
            }
            if (wait > TimeSpan.Zero)
            {
                await Task.WhenAny(Task.Delay(wait), _wake.Task);
                if (_wake.Task.IsCompleted) _wake = new(TaskCreationOptions.RunContinuationsAsynchronously);
            }
        }
    }

    /// <summary>Typed in the page: queued for the device or server, and output is read at the fast pace again.</summary>
    private void Type(string data)
    {
        if (_queue is null || _sessionId is null) return;
        _queue.Add(data);
        _pacer.Activity(DateTimeOffset.UtcNow);
        _wake.TrySetResult();
    }

    private async Task SendSize()
    {
        if (_sessionId is not { } sid || App.Current.Credentials() is not { } c) return;
        try { await c.Gateway.TerminalResizeAsync(c.Token, _subject, sid, _cols, _rows); }
        catch (Exception e) when (e is GatewayException) { /* the next resize tries again; the shell works at the old size */ }
    }

    /// <summary>The shell exited or the device lost it: say so and offer a new one.</summary>
    private void Ended(int generation)
    {
        if (generation != _generation || _closed) return;
        _queue?.Close();
        _queue = null;
        _sessionId = null;
        Post(JsonSerializer.Serialize(new { type = "text", data = "\r\n\u001b[2m[" + DeviceTerminal.SessionClosed + "]\u001b[0m\r\n" }));
        Show(DeviceTerminal.SessionClosed, InfoBarSeverity.Informational, restart: true);
    }

    private void Restart()
    {
        if (_starting) return;
        var old = _sessionId;
        _generation++;
        _queue?.Close();
        _queue = null;
        _sessionId = null;
        if (old is not null) _ = Stop(old);
        _info.IsOpen = false;
        // A clean screen for the new shell.
        Post(JsonSerializer.Serialize(new { type = "text", data = "\u001bc" }));
        _ = Start();
    }

    /// <summary>Best effort: closing never waits for it.</summary>
    private async Task Stop(string sid)
    {
        if (App.Current.Credentials() is not { } c) return;
        try { await c.Gateway.TerminalStopAsync(c.Token, _subject, sid); }
        catch (Exception) { /* the device ends idle shells on its own */ }
    }

    private void OnClosed()
    {
        _closed = true;
        _generation++;
        _resizeTimer.Stop();
        _queue?.Close();
        _wake.TrySetResult();
        if (_sessionId is { } sid) _ = Stop(sid);
        _sessionId = null;
        OpenWindows.Remove(_subject.Key);
        try { _view.Close(); } catch (Exception) { }
    }
}
