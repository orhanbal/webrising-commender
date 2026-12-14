using System.Text.Json;
using Wecommander.Center.Core;
using Xunit;

namespace Wecommander.Center.Core.Tests;

public class ApprovalPlainTests
{
    private static ApprovalRequest Request(string kind, string actionJson) => new()
    {
        Id = "r1",
        DeviceId = "d1",
        ActionKind = kind,
        Action = JsonDocument.Parse(actionJson).RootElement.Clone(),
    };

    [Fact]
    public void ARestartSaysWhatHappensAndWhatToWatch()
    {
        var plain = ApprovalPlain.Describe(Request("service_action", """{"kind":"service_action","unit":"nginx","action":"restart"}"""), "web-01");
        Assert.Contains("web-01", plain.Title);
        Assert.Contains("yeniden başlatmak", plain.Title);
        Assert.Contains("nginx", plain.WhatHappens);
        Assert.NotNull(plain.Caution);
        Assert.Contains("service_action", plain.Technical);
        Assert.Null(plain.Reason);
    }

    [Fact]
    public void StopAndStartAreToldApart()
    {
        var stop = ApprovalPlain.Describe(Request("docker_container_action", """{"container":"web","action":"stop"}"""), "pc");
        var start = ApprovalPlain.Describe(Request("docker_container_action", """{"container":"web","action":"start"}"""), "pc");
        Assert.Contains("durdurmak", stop.Title);
        Assert.Contains("başlatmak", start.Title);
        Assert.Null(start.Caution);
        var owner = ApprovalPlain.Describe(Request("server_restart_owner", """{"ownerKind":"service","id":"php-fpm"}"""), "pc");
        Assert.Contains("php-fpm", owner.WhatHappens);
        Assert.Contains("yeniden başlatmak", owner.Title);
    }

    [Fact]
    public void FilesNameThePathAndAFolderDeleteSaysSo()
    {
        var write = ApprovalPlain.Describe(Request("fs_write", """{"path":"D:\\api\\.env.example","contentBase64":"YQ==","createParents":false}"""), "DESKTOP");
        Assert.Contains(".env.example", write.WhatHappens);
        var file = ApprovalPlain.Describe(Request("fs_delete", """{"path":"/var/log/old.log","recursive":false}"""), "web");
        var folder = ApprovalPlain.Describe(Request("fs_delete", """{"path":"/var/log/old","recursive":true}"""), "web");
        Assert.NotEqual(file.Title, folder.Title);
        Assert.Contains("klasör", folder.Title);
        Assert.NotNull(file.Caution);
        var move = ApprovalPlain.Describe(Request("fs_move", """{"source":"/a.txt","destination":"/b.txt"}"""), "web");
        Assert.Contains("/a.txt", move.WhatHappens);
        Assert.Contains("/b.txt", move.WhatHappens);
    }

    [Fact]
    public void ACommandKeepsTheCommandInTheTechnicalDetailsOnly()
    {
        var plain = ApprovalPlain.Describe(Request("process_exec", """{"command":"rm -rf /tmp/x","reason":"Geçici dosyalar yer kaplıyor"}"""), "web");
        Assert.DoesNotContain("rm -rf", plain.Title);
        Assert.DoesNotContain("rm -rf", plain.WhatHappens);
        Assert.Contains("rm -rf /tmp/x", plain.Technical);
        Assert.Equal("Geçici dosyalar yer kaplıyor", plain.Reason);
        Assert.NotNull(plain.Caution);
    }

    [Fact]
    public void PowerSaysRestartOrShutdown()
    {
        var restart = ApprovalPlain.Describe(Request("machine_power", """{"action":"restart","confirmName":"pc","delaySeconds":0}"""), "pc");
        var shutdown = ApprovalPlain.Describe(Request("machine_power", """{"action":"shutdown","confirmName":"pc","delaySeconds":0}"""), "pc");
        Assert.Contains("yeniden başlatmak", restart.Title);
        Assert.Contains("kapatmak", shutdown.Title);
    }

    [Fact]
    public void AnUnknownToolGetsASafeGenericText()
    {
        var plain = ApprovalPlain.Describe(Request("brand_new_tool", """{"x":1}"""), "web");
        Assert.Contains("web", plain.Title);
        Assert.Contains("brand_new_tool", plain.WhatHappens);
        Assert.NotNull(plain.Caution);
        Assert.Equal("brand_new_tool", plain.Technical);
        // No action object at all (an older server) never throws.
        var bare = ApprovalPlain.Describe(new ApprovalRequest { ActionKind = "fs_delete" }, "web");
        Assert.False(string.IsNullOrWhiteSpace(bare.WhatHappens));
    }

    [Fact]
    public void EveryKnownKindHasItsOwnSentence()
    {
        var generic = ApprovalPlain.Describe(Request("brand_new_tool", "{}"), "x").Title;
        foreach (var kind in new[] { "process_exec", "process_kill", "task_start", "task_cancel", "terminal_start", "terminal_stop", "terminal_input",
                     "fs_delete", "fs_move", "fs_write", "fs_mkdir", "server_cleanup_run", "server_process_signal", "server_restart_owner",
                     "docker_container_action", "service_action", "machine_power", "scheduled_task_create", "scheduled_task_update",
                     "scheduled_task_delete", "scheduled_task_run_now" })
        {
            var plain = ApprovalPlain.Describe(Request(kind, """{"action":"restart"}"""), "x");
            Assert.NotEqual(generic, plain.Title);
            Assert.False(string.IsNullOrWhiteSpace(plain.WhatHappens), kind);
        }
    }
}
