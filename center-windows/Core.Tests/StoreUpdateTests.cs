using System.Net;
using System.Text;
using System.Text.Json;
using Wecommander.Center.Core;
using Xunit;

public class StoreUpdateTests
{
    [Fact]
    public void TheStoreProgressMapsToTheReportedStages()
    {
        Assert.Null(StoreUpdateProgress.Map("Pending", 0));
        Assert.Equal((UpdateProgress.Downloading, 0d), StoreUpdateProgress.Map("Downloading", 0));
        Assert.Equal((UpdateProgress.Downloading, 50d), StoreUpdateProgress.Map("Downloading", 0.4));
        // 0.8 is the end of the download and the start of the install.
        Assert.Equal((UpdateProgress.Installing, 0d), StoreUpdateProgress.Map("Downloading", 0.8));
        var installing = StoreUpdateProgress.Map("Deploying", 0.9)!.Value;
        Assert.Equal(UpdateProgress.Installing, installing.Stage);
        Assert.Equal(50, installing.Percent, 6);
        // Deploying with a download fraction not moved on yet is still the install.
        Assert.Equal((UpdateProgress.Installing, 0d), StoreUpdateProgress.Map("Deploying", 0.3));
        // Just before the end the Store may close the app: "restarting" goes out first.
        Assert.Equal((UpdateProgress.Restarting, 100d), StoreUpdateProgress.Map("Deploying", 0.99));
        Assert.Equal((UpdateProgress.Restarting, 100d), StoreUpdateProgress.Map("Completed", 1));
        // Out of range or NaN is clamped.
        Assert.Equal((UpdateProgress.Downloading, 0d), StoreUpdateProgress.Map("Downloading", double.NaN));
        Assert.Equal((UpdateProgress.Downloading, 0d), StoreUpdateProgress.Map("Downloading", -1));
        // Failures report nothing here: the final result says why.
        Assert.Null(StoreUpdateProgress.Map("Canceled", 0.5));
        Assert.Null(StoreUpdateProgress.Map("ErrorWiFiRequired", 0.1));
    }

    [Fact]
    public void FailedStatesAreRecognisedAndExplained()
    {
        foreach (var s in new[] { "Canceled", "OtherError", "ErrorLowBattery", "ErrorWiFiRecommended", "ErrorWiFiRequired" })
            Assert.True(StoreUpdateProgress.IsFailure(s));
        foreach (var s in new[] { "Pending", "Downloading", "Deploying", "Completed" })
            Assert.False(StoreUpdateProgress.IsFailure(s));
        Assert.Equal("Store güncellemesi tamamlanamadı: ErrorWiFiRequired", StoreUpdateProgress.FailureText("ErrorWiFiRequired"));
        Assert.Equal("Store güncellemesi tamamlanamadı: ?", StoreUpdateProgress.FailureText(" "));
    }

    [Fact]
    public void AppInfoGoesOutAtStartThenEverySixHoursForTheStoreCopy()
    {
        var s = new AppInfoSchedule();
        var t = new DateTime(2026, 12, 10, 12, 0, 0, DateTimeKind.Utc);
        Assert.False(s.Due(null, t)); // not paired yet
        Assert.True(s.Due("d-1", t));
        s.Sent(packaged: true, ok: true, t);
        Assert.False(s.Due("d-1", t.AddHours(5)));
        Assert.True(s.Due("d-1", t.AddHours(6)));
        // A failed send is tried again after 30 minutes.
        s.Sent(true, ok: false, t.AddHours(6));
        Assert.False(s.Due("d-1", t.AddHours(6).AddMinutes(29)));
        Assert.True(s.Due("d-1", t.AddHours(6).AddMinutes(30)));
        // Paired again as another device: at once.
        s.Sent(true, true, t.AddHours(7));
        Assert.True(s.Due("d-2", t.AddHours(7)));
    }

    [Fact]
    public void AppInfoGoesOutOncePerRunForTheGitHubCopy()
    {
        var s = new AppInfoSchedule();
        var t = new DateTime(2026, 12, 10, 12, 0, 0, DateTimeKind.Utc);
        Assert.True(s.Due("d-1", t));
        s.Sent(packaged: false, ok: true, t);
        Assert.False(s.Due("D-1", t.AddDays(30)));
    }

    private sealed class FakeHandler : HttpMessageHandler
    {
        public List<(HttpMethod Method, string Url, string? Auth, string? Body)> Calls { get; } = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var body = request.Content is null ? null : await request.Content.ReadAsStringAsync(ct);
            Calls.Add((request.Method, request.RequestUri!.ToString(), request.Headers.Authorization?.ToString(), body));
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{\"ok\":true}", Encoding.UTF8, "application/json") };
        }
    }

    [Theory]
    [InlineData(true, true, """{"store":true,"storeUpdateAvailable":true}""")]
    [InlineData(true, false, """{"store":true,"storeUpdateAvailable":false}""")]
    [InlineData(true, null, """{"store":true,"storeUpdateAvailable":null}""")]
    [InlineData(false, null, """{"store":false,"storeUpdateAvailable":null}""")]
    public async Task AppInfoIsPostedForTheOwnDevice(bool store, bool? available, string expected)
    {
        var handler = new FakeHandler();
        var client = new GatewayClient(new HttpClient(handler), "https://wecommander.app/");
        await client.ReportAppInfoAsync("tok", "0F8FAD5B-D9CB-469F-A165-70867728950E", store, available);
        var call = Assert.Single(handler.Calls);
        Assert.Equal(HttpMethod.Post, call.Method);
        Assert.Equal("https://wecommander.app/api/devices/0f8fad5b-d9cb-469f-a165-70867728950e/app-info", call.Url);
        Assert.Equal("Bearer tok", call.Auth);
        Assert.Equal(JsonDocument.Parse(expected).RootElement.ToString(), JsonDocument.Parse(call.Body!).RootElement.ToString());
        Assert.Equal(expected, call.Body);
    }
}
