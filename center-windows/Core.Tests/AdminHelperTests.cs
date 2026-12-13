using System.ComponentModel;
using System.Security.Claims;
using System.Text.Json.Nodes;
using Wecommander.Center.Core;
using Xunit;

public class AdminHelperTests
{
    private sealed class FakeTransport(Func<string, string> answer) : IAdminHelperTransport
    {
        public List<string> Sent { get; } = [];
        public Task<string> ExchangeAsync(string requestLine, TimeSpan timeout, CancellationToken cancel)
        {
            Sent.Add(requestLine);
            return Task.FromResult(answer(requestLine));
        }
    }

    private sealed class FailingTransport(Exception error) : IAdminHelperTransport
    {
        public int Calls { get; private set; }
        public Task<string> ExchangeAsync(string requestLine, TimeSpan timeout, CancellationToken cancel)
        {
            Calls++;
            throw error;
        }
    }

    private sealed class FakeRunner(Func<string, string, bool, (int, string)> run) : ICommandRunner
    {
        public List<(string File, string Args, bool Elevated)> Calls { get; } = [];
        public Task<(int ExitCode, string Output)> RunAsync(string file, string arguments, bool elevated = false)
        {
            Calls.Add((file, arguments, elevated));
            return Task.FromResult(run(file, arguments, elevated));
        }
        public bool AgentProcessRunning() => false;
        public int KillAgentProcesses() => 0;
    }

    private static JsonObject Json(string line) => (JsonObject)JsonNode.Parse(line)!;

    // ---- requests ----

    [Fact]
    public void BuildsTheRequestsOfTheProtocol()
    {
        Assert.Equal("""{"v":1,"op":"ping"}""", AdminHelper.Ping());

        var service = Json(AdminHelper.ServiceAction("Spooler", "restart")!);
        Assert.Equal(1, (int)service["v"]!);
        Assert.Equal("service_action", (string)service["op"]!);
        Assert.Equal("Spooler", (string)service["name"]!);
        Assert.Equal("restart", (string)service["action"]!);

        var mode = Json(AdminHelper.ServiceStartMode("wuauserv", "manual")!);
        Assert.Equal("service_start_mode", (string)mode["op"]!);
        Assert.Equal("manual", (string)mode["mode"]!);

        var task = Json(AdminHelper.ScheduledTask(@"\Microsoft\Windows\Defrag\ScheduledDefrag", "disable")!);
        Assert.Equal("scheduled_task", (string)task["op"]!);
        Assert.Equal(@"\Microsoft\Windows\Defrag\ScheduledDefrag", (string)task["path"]!);
        Assert.Equal("disable", (string)task["action"]!);

        var power = Json(AdminHelper.Power("restart", 30)!);
        Assert.Equal("power", (string)power["op"]!);
        Assert.Equal("restart", (string)power["action"]!);
        Assert.Equal(30, (int)power["delaySeconds"]!);

        // One line each: the helper reads up to the newline.
        foreach (var line in new[] { AdminHelper.Ping(), AdminHelper.ServiceAction("a", "start")!, AdminHelper.ScheduledTask("\\a b", "run")! })
            Assert.DoesNotContain('\n', line);
    }

    [Fact]
    public void RefusesWhatIsNotOnTheListBeforeSending()
    {
        // Services: the agent's name rule, the three actions, never the helper itself.
        Assert.Null(AdminHelper.ServiceAction("Spooler", "delete"));
        Assert.Null(AdminHelper.ServiceAction("Spooler", "enable"));
        Assert.Null(AdminHelper.ServiceAction("bad name", "start"));
        Assert.Null(AdminHelper.ServiceAction("-x", "start"));
        Assert.Null(AdminHelper.ServiceAction("a\"b", "start"));
        Assert.Null(AdminHelper.ServiceAction("", "start"));
        Assert.Null(AdminHelper.ServiceAction(new string('a', 257), "start"));
        Assert.Null(AdminHelper.ServiceAction("WECOMMANDER-Helper", "stop"));
        Assert.Null(AdminHelper.ServiceAction("wecommander-helper", "stop"));
        Assert.Null(AdminHelper.ServiceStartMode("Spooler", "boot"));
        Assert.Null(AdminHelper.ServiceStartMode("WECOMMANDER-Helper", "disabled"));
        Assert.NotNull(AdminHelper.ServiceAction("MSSQL$SQLEXPRESS".Replace("$", "_"), "start"));
        Assert.NotNull(AdminHelper.ServiceAction("svc.name@1-2", "stop"));

        // Task paths: \ first, no quotes or control characters, ≤ 260.
        Assert.Null(AdminHelper.ScheduledTask("Microsoft\\x", "run"));
        Assert.Null(AdminHelper.ScheduledTask("\\a\"b", "run"));
        Assert.Null(AdminHelper.ScheduledTask("\\a\nb", "run"));
        Assert.Null(AdminHelper.ScheduledTask("\\" + new string('a', 260), "run"));
        Assert.NotNull(AdminHelper.ScheduledTask("\\" + new string('a', 259), "run"));
        Assert.Null(AdminHelper.ScheduledTask("\\a", "create"));
        foreach (var action in AdminHelper.TaskActions.Where(a => a != "delete"))
            Assert.NotNull(AdminHelper.ScheduledTask(@"\Microsoft\Windows\x", action));

        // Delete: only tasks in \WECOMMANDER\ (LocalTasks.Delete's rule).
        Assert.Null(AdminHelper.ScheduledTask(@"\Microsoft\Windows\Defrag\ScheduledDefrag", "delete"));
        Assert.Null(AdminHelper.ScheduledTask(@"\WECOMMANDER\..\Microsoft\x", "delete"));
        Assert.Null(AdminHelper.ScheduledTask(@"\WECOMMANDER\", "delete"));
        Assert.NotNull(AdminHelper.ScheduledTask(@"\WECOMMANDER\yedek", "delete"));

        // Power: restart or shutdown, 0..600 s.
        Assert.Null(AdminHelper.Power("sleep", 0));
        Assert.Null(AdminHelper.Power("restart", -1));
        Assert.Null(AdminHelper.Power("restart", 601));
        Assert.NotNull(AdminHelper.Power("shutdown", 0));
        Assert.NotNull(AdminHelper.Power("restart", 600));
    }

    [Fact]
    public void MapsTheSchedulerScreensCommandsToHelperRequests()
    {
        Assert.Equal((@"\Microsoft\x", "run"), AdminHelper.TaskOperation(LocalTasks.Run(@"\Microsoft\x")));
        Assert.Equal((@"\Microsoft\x", "enable"), AdminHelper.TaskOperation(LocalTasks.SetEnabled(@"\Microsoft\x", true)));
        Assert.Equal((@"\Microsoft\x", "disable"), AdminHelper.TaskOperation(LocalTasks.SetEnabled(@"\Microsoft\x", false)));
        Assert.Equal((@"\WECOMMANDER\yedek", "delete"), AdminHelper.TaskOperation(LocalTasks.Delete(@"\WECOMMANDER\yedek")!));
        Assert.Equal((@"\x", "end"), AdminHelper.TaskOperation(["/END", "/TN", @"\x"]));
        // Creating is not on the helper's list; a delete outside our folder is refused.
        Assert.Null(AdminHelper.TaskOperation(LocalTasks.Create(new LocalTaskSpec("yedek", @"C:\a.exe", "", "daily", "03:00", []))));
        Assert.Null(AdminHelper.TaskOperation(["/delete", "/tn", @"\Microsoft\x", "/f"]));
        Assert.Null(AdminHelper.TaskOperation(["/run", "/tn"]));
        Assert.Null(AdminHelper.TaskOperation(["/run", "/tn", @"\x", "/i"]));
        Assert.Null(AdminHelper.TaskOperation(["/change", "/tn", @"\x", "/tr", "calc"]));
    }

    // ---- replies and errors ----

    [Fact]
    public void ParsesReplies()
    {
        var ok = AdminHelper.ParseReply("""{"ok":true,"output":"done"}""");
        Assert.True(ok.Ok);
        Assert.Equal("done", ok.Output);
        Assert.Null(ok.Error);
        Assert.Equal("1.0.1700", AdminHelper.ParseReply("""{"ok":true,"version":"1.0.1700"}""").Version);

        var refused = AdminHelper.ParseReply("""{"ok":false,"error":"not_owner"}""" + "\r\n");
        Assert.False(refused.Ok);
        Assert.Equal(AdminHelper.ErrorNotOwner, refused.Error);
        Assert.False(refused.Unavailable);

        foreach (var bad in new[] { "", "  ", "not json", "[]", """{"ok":false}""", """{"ok":"true"}""" })
        {
            var r = AdminHelper.ParseReply(bad);
            Assert.False(r.Ok);
            Assert.Equal(AdminHelper.ErrorBadReply, r.Error);
        }
    }

    [Fact]
    public void ExplainsErrors()
    {
        static string Text(string? e) => AdminHelper.ErrorText(new AdminHelperReply(false, Error: e));
        Assert.Contains("hesabına izin vermiyor", Text(AdminHelper.ErrorNotOwner));
        Assert.Contains("güncelle", Text(AdminHelper.ErrorUnknownOp));
        Assert.Contains("güncelle", Text("unsupported_version"));
        Assert.Equal("Bu servis korunuyor; değiştirilemez.", Text("protected_service"));
        Assert.Equal(Text(AdminHelper.ErrorInvalid), Text("bad_request"));
        Assert.Equal("İstek çok uzun.", Text("request_too_large"));
        Assert.Equal("Yönetici yardımcısı yanıt vermedi.", Text(AdminHelper.ErrorUnavailable));
        Assert.Equal("Yönetici yardımcısının yanıtı okunamadı.", Text(AdminHelper.ErrorBadReply));
        Assert.Equal("Yönetici yardımcısının yanıtı okunamadı.", Text(null));
        // The helper's own message is shown as it came.
        Assert.Equal("Korunan servis: RpcSs", Text("Korunan servis: RpcSs"));
        Assert.Equal("", AdminHelper.ErrorText(new AdminHelperReply(true)));
    }

    [Fact]
    public async Task TheClientSendsOneLineAndReadsTheReply()
    {
        var transport = new FakeTransport(_ => """{"ok":true,"version":"1.0.9"}""");
        var client = new AdminHelperClient(transport);
        Assert.True(await client.AvailableAsync());
        Assert.Equal("1.0.9", (await client.PingAsync()).Version);
        Assert.True((await client.ServiceActionAsync("Spooler", "start")).Ok);
        Assert.True((await client.PowerAsync("restart", 5)).Ok);
        Assert.Equal("scheduled_task", (string)Json((await Send(client, transport, c => c.ScheduledTaskAsync(@"\x", "run"))))["op"]!);
        Assert.All(transport.Sent, s => Assert.StartsWith("""{"v":1,"op":""", s));
    }

    private static async Task<string> Send(AdminHelperClient client, FakeTransport transport, Func<AdminHelperClient, Task<AdminHelperReply>> call)
    {
        await call(client);
        return transport.Sent[^1];
    }

    [Fact]
    public async Task AnInvalidRequestIsNeverSent()
    {
        var transport = new FakeTransport(_ => """{"ok":true}""");
        var client = new AdminHelperClient(transport);
        var r = await client.ScheduledTaskAsync(@"\Microsoft\x", "delete");
        Assert.False(r.Ok);
        Assert.Equal(AdminHelper.ErrorInvalid, r.Error);
        Assert.False((await client.PowerAsync("restart", 9999)).Ok);
        Assert.Empty(transport.Sent);

        var tooLong = await client.CallAsync("""{"v":1,"op":"ping","x":""" + "\"" + new string('a', AdminHelper.MaxRequest) + "\"}");
        Assert.Equal(AdminHelper.ErrorTooLarge, tooLong.Error);
        Assert.Empty(transport.Sent);
    }

    [Theory]
    [InlineData(typeof(TimeoutException))]
    [InlineData(typeof(IOException))]
    [InlineData(typeof(UnauthorizedAccessException))]
    [InlineData(typeof(OperationCanceledException))]
    public async Task NoPipeMeansUnavailable(Type error)
    {
        var client = new AdminHelperClient(new FailingTransport((Exception)Activator.CreateInstance(error)!));
        var r = await client.PingAsync();
        Assert.True(r.Unavailable);
        Assert.False(await client.AvailableAsync());
    }

    [Fact]
    public async Task TheCallersCancellationIsPassedOn()
    {
        using var cts = new CancellationTokenSource();
        cts.Cancel();
        var client = new AdminHelperClient(new FailingTransport(new OperationCanceledException(cts.Token)));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => client.PingAsync(cts.Token));
    }

    // ---- status, install, uninstall ----

    [Fact]
    public void ParsesHelperStatus()
    {
        var running = AdminHelper.ParseStatus("""{"installed":true,"running":true,"version":"1.0.1700","owners":["S-1-5-21-1-2-3-1001"]}""");
        Assert.Equal(AdminHelperState.Running, running.State);
        Assert.Equal("1.0.1700", running.Version);
        Assert.Equal(["S-1-5-21-1-2-3-1001"], running.Owners);

        // A log line before the JSON is skipped.
        var stopped = AdminHelper.ParseStatus("helper: service stopped\n{\"installed\":true,\"running\":false,\"version\":\"1\",\"owners\":[]}\n");
        Assert.Equal(AdminHelperState.Installed, stopped.State);

        Assert.Equal(AdminHelperState.NotInstalled, AdminHelper.ParseStatus("""{"installed":false,"running":false,"owners":[]}""").State);
        // "running" without "installed" does not count; an agent without the helper prints usage.
        Assert.Equal(AdminHelperState.NotInstalled, AdminHelper.ParseStatus("""{"installed":false,"running":true}""").State);
        Assert.Equal(AdminHelperState.NotInstalled, AdminHelper.ParseStatus("error: unrecognized subcommand 'helper'").State);
        Assert.Equal(AdminHelperState.NotInstalled, AdminHelper.ParseStatus("").State);
        Assert.Equal(AdminHelperState.NotInstalled, AdminHelper.ParseStatus("{broken").State);

        Assert.Equal("Çalışıyor", AdminHelper.StateText(AdminHelperState.Running));
        Assert.Equal("Kurulu", AdminHelper.StateText(AdminHelperState.Installed));
        Assert.Equal("Kurulu değil", AdminHelper.StateText(AdminHelperState.NotInstalled));
    }

    [Fact]
    public void BuildsTheInstallCommandLines()
    {
        Assert.Equal("helper install --owner-sid S-1-5-21-111-222-333-1001", AdminHelper.InstallArguments("S-1-5-21-111-222-333-1001"));
        Assert.Null(AdminHelper.InstallArguments(null));
        Assert.Null(AdminHelper.InstallArguments("S-1-5-21-1 & calc"));
        Assert.Null(AdminHelper.InstallArguments("S-1-5-21-1\" --x"));
        Assert.Null(AdminHelper.InstallArguments("Administrators"));
        Assert.Equal("helper uninstall", AdminHelper.UninstallArguments);
        Assert.Equal("helper status", AdminHelper.StatusArguments);
    }

    [Fact]
    public async Task InstallsAndUninstallsWithOneUacPrompt()
    {
        var runner = new FakeRunner((_, _, _) => (0, ""));
        Assert.Null(await AdminHelper.InstallAsync(runner, @"C:\app\webrising-commender.exe", "S-1-5-21-1-2-3-1001", install: true));
        Assert.Null(await AdminHelper.InstallAsync(runner, @"C:\app\webrising-commender.exe", null, install: false));
        Assert.Equal([
            (@"C:\app\webrising-commender.exe", "helper install --owner-sid S-1-5-21-1-2-3-1001", true),
            (@"C:\app\webrising-commender.exe", "helper uninstall", true),
        ], runner.Calls);

        Assert.Equal(AdminHelper.NoAgentText, await AdminHelper.InstallAsync(runner, null, "S-1-5-21-1-2-3-1001", true));
        Assert.NotNull(await AdminHelper.InstallAsync(runner, "agent.exe", "bad sid", true));
        Assert.Equal(2, runner.Calls.Count);

        var failing = new FakeRunner((_, _, _) => (3, ""));
        Assert.Equal("Yönetici yardımcısı kurulamadı (kod 3).", await AdminHelper.InstallAsync(failing, "agent.exe", "S-1-5-21-1-2-3-1001", true));
        Assert.Equal("Yönetici yardımcısı kaldırılamadı (kod 3).", await AdminHelper.InstallAsync(failing, "agent.exe", null, false));

        var declined = new FakeRunner((_, _, _) => throw new Win32Exception(1223));
        Assert.Equal("Yönetici onayı verilmedi.", await AdminHelper.InstallAsync(declined, "agent.exe", "S-1-5-21-1-2-3-1001", true));
    }

    [Fact]
    public async Task StatusPingsFirstThenAsksTheAgent()
    {
        var up = new AdminHelperClient(new FakeTransport(_ => """{"ok":true,"version":"1.0.5"}"""));
        var runner = new FakeRunner((_, _, _) => (0, """{"installed":true,"running":false,"owners":[]}"""));
        var running = await AdminHelper.StatusAsync(up, runner, "agent.exe");
        Assert.Equal(AdminHelperState.Running, running.State);
        Assert.Equal("1.0.5", running.Version);
        Assert.Empty(runner.Calls);

        var down = new AdminHelperClient(new FailingTransport(new TimeoutException()));
        Assert.Equal(AdminHelperState.Installed, (await AdminHelper.StatusAsync(down, runner, "agent.exe")).State);
        Assert.Equal(("agent.exe", "helper status", false), runner.Calls.Single());
        Assert.Equal(AdminHelperState.NotInstalled, (await AdminHelper.StatusAsync(down, runner, null)).State);
    }

    [Fact]
    public void FindsTheAgentThatInstallsIt()
    {
        Assert.Equal("embedded.exe", AdminHelper.InstallerExe("embedded.exe", "installed.exe", _ => true));
        Assert.Equal("installed.exe", AdminHelper.InstallerExe("embedded.exe", "installed.exe", p => p == "installed.exe"));
        Assert.Null(AdminHelper.InstallerExe("embedded.exe", null, _ => false));
    }

    [Fact]
    public void TrustsOnlyAPipeServedFromTheAdminOnlyFolder()
    {
        const string pf = @"C:\Program Files";
        Assert.Equal(Path.Combine(pf, "WECOMMANDER Helper", "wecommander-agent.exe"), AdminHelper.HelperExe(pf));
        Assert.True(AdminHelper.IsHelperExe(AdminHelper.HelperExe(pf), pf));
        Assert.True(AdminHelper.IsHelperExe(AdminHelper.HelperExe(pf).ToUpperInvariant(), pf));
        Assert.True(AdminHelper.IsHelperExe(@"\\?\" + AdminHelper.HelperExe(pf), pf));
        Assert.False(AdminHelper.IsHelperExe(@"C:\Users\a\AppData\Local\wecommander-agent.exe", pf));
        Assert.False(AdminHelper.IsHelperExe(null, pf));
    }

    // ---- first run ----

    [Fact]
    public void OffersItOnceToAdministrators()
    {
        Assert.True(AdminHelper.ShouldOffer(false, AdminHelperState.NotInstalled, true, true, false));
        Assert.False(AdminHelper.ShouldOffer(true, AdminHelperState.NotInstalled, true, true, false)); // answered
        Assert.False(AdminHelper.ShouldOffer(false, AdminHelperState.Installed, true, true, false));
        Assert.False(AdminHelper.ShouldOffer(false, AdminHelperState.Running, true, true, false));
        Assert.False(AdminHelper.ShouldOffer(false, AdminHelperState.NotInstalled, false, true, false)); // standard user
        Assert.False(AdminHelper.ShouldOffer(false, AdminHelperState.NotInstalled, true, false, false)); // no agent
        Assert.False(AdminHelper.ShouldOffer(false, AdminHelperState.NotInstalled, true, true, true)); // CI smoke test
    }

    [Fact]
    public void ASplitTokenStillCountsAsAdministrator()
    {
        Assert.True(AdminHelper.AdministratorsMember([(ClaimTypes.DenyOnlySid, "S-1-5-32-544")]));
        Assert.True(AdminHelper.AdministratorsMember([(ClaimTypes.GroupSid, "S-1-5-32-545"), (ClaimTypes.GroupSid, "S-1-5-32-544")]));
        Assert.False(AdminHelper.AdministratorsMember([(ClaimTypes.GroupSid, "S-1-5-32-545")]));
        Assert.False(AdminHelper.AdministratorsMember([(ClaimTypes.Name, "S-1-5-32-544")]));
        Assert.False(AdminHelper.AdministratorsMember([]));
    }

    [Fact]
    public void ReadsThisComputersDeviceId()
    {
        Assert.Equal("0b6c2f7e-1111-2222-3333-444455556666", AdminHelper.DeviceId("""{"deviceId":"0b6c2f7e-1111-2222-3333-444455556666","name":"PC"}"""));
        Assert.Null(AdminHelper.DeviceId("{}"));
        Assert.Null(AdminHelper.DeviceId("not json"));
        Assert.Null(AdminHelper.DeviceId(null));
    }

    // ---- a refused change ----

    [Fact]
    public async Task ARefusedTaskChangeGoesThroughTheHelper()
    {
        var transport = new FakeTransport(_ => """{"ok":true}""");
        var helper = new AdminHelperClient(transport);
        var args = LocalTasks.SetEnabled(@"\Microsoft\x", false);
        var r = await AdminHelper.RunTaskAsync(args, _ => (AdminHelper.NeedsApproval, true), helper);
        Assert.Equal(AdminActionOutcome.Done, r.Outcome);
        Assert.True(r.ViaHelper);
        var sent = Json(transport.Sent.Single());
        Assert.Equal(@"\Microsoft\x", (string)sent["path"]!);
        Assert.Equal("disable", (string)sent["action"]!);
    }

    [Fact]
    public async Task WithoutTheHelperTheScreenOffersOneUacPrompt()
    {
        var args = LocalTasks.Run(@"\Microsoft\x");
        var none = await AdminHelper.RunTaskAsync(args, _ => ("denied", true), new AdminHelperClient(new FailingTransport(new TimeoutException())));
        Assert.Equal(AdminActionOutcome.NeedsApproval, none.Outcome);
        Assert.Equal("Bu işlem yönetici onayı istiyor.", none.Message);
        Assert.DoesNotContain("yönetici olarak", none.Message!);

        var notOwner = await AdminHelper.RunTaskAsync(args, _ => ("denied", true), new AdminHelperClient(new FakeTransport(_ => """{"ok":false,"error":"not_owner"}""")));
        Assert.Equal(AdminActionOutcome.NeedsApproval, notOwner.Outcome);

        Assert.Equal(AdminActionOutcome.NeedsApproval, (await AdminHelper.RunTaskAsync(args, _ => ("denied", true), null)).Outcome);

        // Creating is not on the helper's list: the prompt is offered without asking it.
        var transport = new FakeTransport(_ => """{"ok":true}""");
        var create = LocalTasks.Create(new LocalTaskSpec("yedek", @"C:\a.exe", "", "daily", "03:00", []));
        Assert.Equal(AdminActionOutcome.NeedsApproval, (await AdminHelper.RunTaskAsync(create, _ => ("denied", true), new AdminHelperClient(transport))).Outcome);
        Assert.Empty(transport.Sent);
    }

    [Fact]
    public async Task OtherOutcomesOfATaskChange()
    {
        var transport = new FakeTransport(_ => """{"ok":false,"error":"ERROR: The system cannot find the file specified."}""");
        var helper = new AdminHelperClient(transport);
        var args = LocalTasks.Run(@"\Microsoft\x");
        Assert.Equal(AdminActionOutcome.Done, (await AdminHelper.RunTaskAsync(args, _ => (null, false), helper)).Outcome);
        var failed = await AdminHelper.RunTaskAsync(args, _ => ("no such task", false), helper);
        Assert.Equal(AdminActionOutcome.Failed, failed.Outcome);
        Assert.Equal("no such task", failed.Message);
        Assert.Empty(transport.Sent);

        var helperFailed = await AdminHelper.RunTaskAsync(args, _ => ("denied", true), helper);
        Assert.Equal(AdminActionOutcome.Failed, helperFailed.Outcome);
        Assert.Equal("ERROR: The system cannot find the file specified.", helperFailed.Message);
    }

    [Fact]
    public async Task TheElevatedRunQuotesEachArgument()
    {
        var runner = new FakeRunner((_, _, _) => (0, ""));
        var r = await AdminHelper.RunElevatedAsync(runner, @"C:\Windows\System32\schtasks.exe", LocalTasks.SetEnabled(@"\Vendor Folder\My Task", true));
        Assert.Equal(AdminActionOutcome.Done, r.Outcome);
        Assert.Equal((@"C:\Windows\System32\schtasks.exe", "/change /tn \"\\Vendor Folder\\My Task\" /enable", true), runner.Calls.Single());

        var failed = await AdminHelper.RunElevatedAsync(new FakeRunner((_, _, _) => (1, "")), "schtasks.exe", ["/run", "/tn", @"\x"]);
        Assert.Equal(AdminActionOutcome.Failed, failed.Outcome);
        Assert.Equal("Komut 1 koduyla bitti.", failed.Message);

        var declined = await AdminHelper.RunElevatedAsync(new FakeRunner((_, _, _) => throw new Win32Exception(1223)), "schtasks.exe", ["/run", "/tn", @"\x"]);
        Assert.Equal(AdminActionOutcome.Failed, declined.Outcome);
        Assert.Equal("Yönetici onayı verilmedi.", declined.Message);
    }

    [Theory]
    [InlineData("plain", "plain")]
    [InlineData("", "\"\"")]
    [InlineData("two words", "\"two words\"")]
    [InlineData("a\"b", "\"a\\\"b\"")]
    [InlineData(@"C:\dir\", @"C:\dir\")]
    [InlineData(@"C:\my dir\", "\"C:\\my dir\\\\\"")]
    [InlineData("a\\\"b c", "\"a\\\\\\\"b c\"")]
    public void QuotesLikeWindowsSplitsArguments(string arg, string quoted) => Assert.Equal(quoted, AdminHelper.Quote(arg));
}
