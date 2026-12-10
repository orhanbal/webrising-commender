namespace Wecommander.Center.Core;

/// <summary>
/// The Microsoft Store copy updating itself (App/App.StoreUpdate.cs) as the
/// update-progress stages the other apps show. Windows.Services.Store reports
/// a <c>StorePackageUpdateStatus</c>: <c>PackageDownloadProgress</c> runs
/// 0–0.8 while downloading and 0.8–1 while installing, with a
/// <c>PackageUpdateState</c> (Pending, Downloading, Deploying, Completed,
/// Canceled, OtherError, ErrorLowBattery, ErrorWiFiRecommended, ErrorWiFiRequired).
/// The states are passed here by name so this stays free of WinRT.
/// </summary>
public static class StoreUpdateProgress
{
    /// <summary>Where the download ends and the install starts.</summary>
    public const double InstallFrom = 0.8;
    /// <summary>
    /// From here on the Store may close the app at any moment to swap the
    /// package in, so "restarting" is reported before that can happen.
    /// </summary>
    public const double RestartingFrom = 0.98;

    public const string Pending = "Pending", Downloading = "Downloading", Deploying = "Deploying", Completed = "Completed";

    /// <summary>
    /// The stage and percent (0–100 within the stage) for one progress
    /// report; null when there is nothing to show yet (Pending) or the state
    /// is a failure (the final result says why).
    /// </summary>
    public static (string Stage, double Percent)? Map(string state, double progress)
    {
        var p = double.IsNaN(progress) ? 0 : Math.Clamp(progress, 0, 1);
        switch (state)
        {
            case Completed:
                return (UpdateProgress.Restarting, 100);
            case Downloading:
            case Deploying:
                if (p >= RestartingFrom) return (UpdateProgress.Restarting, 100);
                // Deploying with a stale download fraction is still installing.
                if (p < InstallFrom && state == Downloading) return (UpdateProgress.Downloading, p / InstallFrom * 100);
                return (UpdateProgress.Installing, Math.Max(0, p - InstallFrom) / (1 - InstallFrom) * 100);
            default:
                return null;
        }
    }

    /// <summary>A failed state: the silent install did not go through (fall back to the Store's own dialog, or report it).</summary>
    public static bool IsFailure(string state) => state is not (Pending or Downloading or Deploying or Completed);

    /// <summary>The message sent with "failed": the state's name or the exception's text, never empty.</summary>
    public static string FailureText(string? detail) =>
        L.F("Store güncellemesi tamamlanamadı: {0}", string.IsNullOrWhiteSpace(detail) ? "?" : detail.Trim());
}

/// <summary>
/// When this app tells the gateway how it was installed
/// (POST /api/devices/{id}/app-info): at start once signed in and paired,
/// then a Store copy every 6 hours (and after any Store check); a GitHub copy
/// once per run. A failed send is tried again after 30 minutes. A different
/// own device (paired again) starts over.
/// </summary>
public sealed class AppInfoSchedule
{
    public static readonly TimeSpan StoreEvery = TimeSpan.FromHours(6);
    public static readonly TimeSpan RetryAfter = TimeSpan.FromMinutes(30);

    private string? _device;
    private DateTime _next = DateTime.MinValue;

    public bool Due(string? deviceId, DateTime now)
    {
        if (string.IsNullOrEmpty(deviceId)) return false;
        if (!string.Equals(deviceId, _device, StringComparison.OrdinalIgnoreCase))
        {
            _device = deviceId;
            _next = DateTime.MinValue;
        }
        return now >= _next;
    }

    /// <summary>After a send (or a send that is under way, so the tick does not start another).</summary>
    public void Sent(bool packaged, bool ok, DateTime now) =>
        _next = !ok ? now + RetryAfter : packaged ? now + StoreEvery : DateTime.MaxValue;
}
