using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Wecommander.Center.Core;

public enum GatewayErrorKind { Unauthorized, Http, Network }

public sealed class GatewayException(GatewayErrorKind kind, int status, string code, string message, string? serverMessage = null, string? field = null)
    : Exception(message)
{
    /// <summary>The field a 400 names (<c>{"error":"invalid_check","field":"target"}</c>), when it names one.</summary>
    public string? Field { get; } = field;
    public GatewayErrorKind Kind { get; } = kind;
    public int Status { get; } = status;
    public string Code { get; } = code;
    /// <summary>The server's own explanation (<c>message</c> in the error body), e.g. why a cron expression is invalid.</summary>
    public string? ServerMessage { get; } = serverMessage;
}

/// <summary>
/// Gateway calls of the Management Center. Every call except sign-in carries
/// the center token; the gateway lets it reach only approvals, autonomous
/// mode, the device list and /api/center/*.
/// </summary>
public sealed class GatewayClient(HttpClient http, string baseUrl)
{
    /// <summary>This app's version, sent with /api/center/me for the console's usage breakdown.</summary>
    public static string AppVersion { get; set; } = "";

    private readonly string _base = baseUrl.TrimEnd('/');

    private async Task<JsonNode?> SendAsync(HttpMethod method, string path, string? token, object? body, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(method, _base + path);
        if (token is not null) request.Headers.Authorization = new("Bearer", token);
        if (body is not null) request.Content = JsonContent.Create(body);
        HttpResponseMessage response;
        try
        {
            response = await http.SendAsync(request, ct).ConfigureAwait(false);
        }
        catch (TaskCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new GatewayException(GatewayErrorKind.Network, 0, "timeout", L.T("Sunucuya ulaşılamıyor (zaman aşımı)."));
        }
        catch (HttpRequestException)
        {
            throw new GatewayException(GatewayErrorKind.Network, 0, "network", L.T("Sunucuya ulaşılamıyor (bağlantı kurulamadı)."));
        }
        using (response)
        {
            JsonNode? json = null;
            try { json = JsonNode.Parse(await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false)); }
            catch (JsonException) { }
            var status = (int)response.StatusCode;
            if (response.StatusCode == HttpStatusCode.Unauthorized)
                throw new GatewayException(GatewayErrorKind.Unauthorized, status, "unauthorized", Texts.SignedOutByServer);
            if (!response.IsSuccessStatusCode)
            {
                var code = json?["error"]?.GetValueKind() == JsonValueKind.String ? json["error"]!.GetValue<string>() : "";
                var serverMessage = json?["message"]?.GetValueKind() == JsonValueKind.String ? json["message"]!.GetValue<string>() : null;
                // The SSH server routes answer {ok:false, error: <text>, code: <code>}: the code is the code, the text the server's own.
                if (json?["code"]?.GetValueKind() == JsonValueKind.String && json["code"]!.GetValue<string>() is { Length: > 0 } explicitCode)
                {
                    serverMessage ??= code.Length > 0 ? code : null;
                    code = explicitCode;
                }
                var field = json?["field"]?.GetValueKind() == JsonValueKind.String ? json["field"]!.GetValue<string>() : null;
                throw new GatewayException(GatewayErrorKind.Http, status, code, Texts.ForErrorCode(code, status), serverMessage, field);
            }
            return json;
        }
    }

    /// <summary>The gateway writes camelCase ("members"); records without
    /// [JsonPropertyName] need case-insensitive names to be read at all.</summary>
    private static readonly JsonSerializerOptions Web = new(JsonSerializerDefaults.Web);

    private static T Read<T>(JsonNode? node) =>
        node.Deserialize<T>(Web) ?? throw new GatewayException(GatewayErrorKind.Network, 0, "bad_response", L.T("Sunucudan beklenmeyen yanıt."));

    private async Task<List<T>> ItemsAsync<T>(string path, string token, CancellationToken ct) =>
        (await SendAsync(HttpMethod.Get, path, token, null, ct).ConfigureAwait(false))?["items"].Deserialize<List<T>>(Web) ?? [];

    public async Task<LinkStart> LinkStartAsync(string name, CancellationToken ct = default) =>
        Read<LinkStart>(await SendAsync(HttpMethod.Post, "/api/center-link/start", null, new { name, platform = "windows" }, ct).ConfigureAwait(false));

    public async Task<LinkPoll> LinkPollAsync(string id, string secret, CancellationToken ct = default) =>
        Read<LinkPoll>(await SendAsync(HttpMethod.Post, "/api/center-link/poll", null, new { requestId = id, requestSecret = secret }, ct).ConfigureAwait(false));

    public async Task<CenterMe> MeAsync(string token, CancellationToken ct = default) =>
        Read<CenterMe>(await SendAsync(HttpMethod.Get, "/api/center/me?platform=windows&version=" + Uri.EscapeDataString(AppVersion) + "&lang=" + Uri.EscapeDataString(L.Current), token, null, ct).ConfigureAwait(false));

    /// <summary>The person's next marketing message or survey (null: none).</summary>
    public async Task<InAppMessage?> MessageAsync(string token, CancellationToken ct = default) =>
        (await SendAsync(HttpMethod.Get, "/api/messages?platform=windows", token, null, ct).ConfigureAwait(false))?["message"] is JsonObject m
            ? m.Deserialize<InAppMessage>(Web) : null;

    /// <summary>action: shown, answered (with a score), dismissed or clicked.</summary>
    public async Task RespondAsync(string token, string id, string action, int? score = null, string? comment = null, CancellationToken ct = default) =>
        await SendAsync(HttpMethod.Post, "/api/messages/respond", token, new { id, platform = "windows", action, score, comment }, ct).ConfigureAwait(false);

    public Task<List<ApprovalRequest>> PendingAsync(string token, CancellationToken ct = default) =>
        ItemsAsync<ApprovalRequest>("/api/approval-requests?status=pending&limit=100", token, ct);

    public async Task<List<Device>> DevicesAsync(string token, CancellationToken ct = default) =>
        (await ItemsAsync<Device>("/api/devices", token, ct).ConfigureAwait(false)).Where(d => d.RevokedAt is null).ToList();

    public Task<List<AutonomyItem>> AutonomyAsync(string token, CancellationToken ct = default) =>
        ItemsAsync<AutonomyItem>("/api/trust/autonomy", token, ct);

    /// <summary>Where and how a request ended, once it left the pending list.</summary>
    public async Task<ApprovalOutcome> OutcomeAsync(string token, string id, CancellationToken ct = default)
    {
        if (!Guid.TryParse(id, out var guid))
            throw new GatewayException(GatewayErrorKind.Http, 400, "invalid_request", Texts.ForErrorCode("invalid_request", 400));
        var node = await SendAsync(HttpMethod.Get, $"/api/approval-requests/{guid:D}", token, null, ct).ConfigureAwait(false);
        return Read<ApprovalOutcome>(node?["item"]);
    }

    public async Task DecideAsync(string token, string id, bool approve, CancellationToken ct = default)
    {
        if (!Guid.TryParse(id, out var guid))
            throw new GatewayException(GatewayErrorKind.Http, 400, "invalid_request", Texts.ForErrorCode("invalid_request", 400));
        await SendAsync(HttpMethod.Post, $"/api/approval-requests/{guid:D}/{(approve ? "approve" : "deny")}", token, new { }, ct).ConfigureAwait(false);
    }

    public async Task SetAutonomyAsync(string token, bool enable, int? minutes, IReadOnlyList<string>? deviceIds, string? password, CancellationToken ct = default)
    {
        var body = new JsonObject { ["enable"] = enable };
        if (enable)
        {
            body["minutes"] = minutes;
            body["currentPassword"] = password ?? "";
        }
        if (deviceIds is not null) body["deviceIds"] = new JsonArray(deviceIds.Select(d => (JsonNode)d).ToArray());
        await SendAsync(HttpMethod.Post, "/api/trust/autonomy", token, body, ct).ConfigureAwait(false);
    }

    /// <summary>The person's SSH servers shared with remote AI, with their AI permissions.</summary>
    public Task<List<SshTarget>> SshTargetsAsync(string token, CancellationToken ct = default) =>
        ItemsAsync<SshTarget>("/api/ssh-targets", token, ct);

    /// <summary>One request of an AI permissions save (Core/AiPermissions.cs builds them).</summary>
    public async Task SendPermissionAsync(string token, AiPermissionRequest request, CancellationToken ct = default) =>
        await SendAsync(new HttpMethod(request.Method), request.Path, token, request.Body, ct).ConfigureAwait(false);

    /// <summary>The subject's allowed commands.</summary>
    public async Task<List<AllowlistEntry>> CommandAllowlistAsync(string token, AiPermissionSubject subject, CancellationToken ct = default) =>
        AiPermissions.ParseAllowlist(await SendAsync(HttpMethod.Get, PermissionPath(subject) + "/command-allowlist", token, null, ct).ConfigureAwait(false));

    public async Task RemoveAllowedCommandAsync(string token, AiPermissionSubject subject, string entryId, CancellationToken ct = default) =>
        await SendAsync(HttpMethod.Delete, AiPermissions.RemovePath(subject, entryId) ?? throw InvalidRequest(), token, null, ct).ConfigureAwait(false);

    private static string PermissionPath(AiPermissionSubject subject) => AiPermissions.BasePath(subject) ?? throw InvalidRequest();

    private static GatewayException InvalidRequest() =>
        new(GatewayErrorKind.Http, 400, "invalid_request", Texts.ForErrorCode("invalid_request", 400));

    private static Guid DeviceGuid(string id) => Guid.TryParse(id, out var guid)
        ? guid
        : throw new GatewayException(GatewayErrorKind.Http, 400, "invalid_request", Texts.ForErrorCode("invalid_request", 400));

    /// <summary>One-time pairing code (5 minutes) for the agent installer on this computer.</summary>
    public async Task<string> PairingCodeAsync(string token, CancellationToken ct = default)
    {
        var node = await SendAsync(HttpMethod.Post, "/api/center/pairing-code", token, new { }, ct).ConfigureAwait(false);
        return node?["pairingCode"]?.GetValue<string>() ?? throw new GatewayException(GatewayErrorKind.Http, 0, "", L.T("Eşleştirme kodu alınamadı."));
    }

    public async Task DisconnectAsync(string token, CancellationToken ct = default) =>
        await SendAsync(HttpMethod.Post, "/api/center/disconnect", token, new { }, ct).ConfigureAwait(false);

    /// <summary>A20: the encrypted host library and its revision (0 = nothing synced yet).</summary>
    public async Task<LibraryState> LibraryAsync(string token, CancellationToken ct = default)
    {
        var node = await SendAsync(HttpMethod.Get, "/api/center/library", token, null, ct).ConfigureAwait(false);
        return new LibraryState(node?["revision"]?.GetValue<long>() ?? 0, node?["envelope"]?.GetValueKind() == JsonValueKind.String ? node["envelope"]!.GetValue<string>() : null);
    }

    /// <summary>
    /// Uploads the library written on top of <paramref name="baseRevision"/>. When another
    /// computer wrote first the server answers 409 with its newer library: returned as
    /// Accepted = false with that state, to merge and try again.
    /// </summary>
    public async Task<(bool Accepted, LibraryState State)> PutLibraryAsync(string token, long baseRevision, string envelope, CancellationToken ct = default)
    {
        try
        {
            var node = await SendAsync(HttpMethod.Put, "/api/center/library", token, new { baseRevision, envelope }, ct).ConfigureAwait(false);
            return (true, new LibraryState(node?["revision"]?.GetValue<long>() ?? baseRevision + 1, envelope));
        }
        catch (GatewayException e) when (e.Status == 409)
        {
            return (false, await LibraryAsync(token, ct).ConfigureAwait(false));
        }
    }

    /// <summary>The workspace's AI operation trail after <paramref name="after"/>, oldest first (admin or owner; 403 otherwise).</summary>
    public async Task<AuditFeed> AuditFeedAsync(string token, long after, int limit = 1000, CancellationToken ct = default) =>
        Read<AuditFeed>(await SendAsync(HttpMethod.Get, $"/api/audit/feed?after={after.ToString(System.Globalization.CultureInfo.InvariantCulture)}&limit={limit.ToString(System.Globalization.CultureInfo.InvariantCulture)}", token, null, ct).ConfigureAwait(false));

    /// <summary>İzleme: live health of every device in the account (viewer and up).</summary>
    public async Task<FleetReply> FleetHealthAsync(string token, CancellationToken ct = default) =>
        Read<FleetReply>(await SendAsync(HttpMethod.Get, "/api/fleet/health", token, null, ct).ConfigureAwait(false));

    /// <summary>Asks a device's agent to update (admin or owner). 409 needs_root / device_offline, 403 role, 422 failed.</summary>
    public async Task<DeviceUpdateReply> RequestDeviceUpdateAsync(string token, string deviceId, CancellationToken ct = default) =>
        Read<DeviceUpdateReply>(await SendAsync(HttpMethod.Post, $"/api/devices/{DeviceGuid(deviceId):D}/update", token, new { }, ct).ConfigureAwait(false));

    /// <summary>Süreçler: a device's processes (viewer and up). 409 device_offline, 404 device_not_found, 422 the device failed.</summary>
    public async Task<DeviceProcessList> DeviceProcessesAsync(string token, string deviceId, CancellationToken ct = default) =>
        DeviceProcesses.Parse(await SendAsync(HttpMethod.Get, $"/api/devices/{DeviceGuid(deviceId):D}/processes", token, null, ct).ConfigureAwait(false))
        ?? throw new GatewayException(GatewayErrorKind.Network, 0, "bad_response", L.T("Sunucudan beklenmeyen yanıt."));

    /// <summary>
    /// Ends a listed process and its children (admin or owner; 403 otherwise).
    /// The start time makes the device refuse a PID reused since the list: a
    /// 422 whose <see cref="GatewayException.Code"/> is the device's own sentence.
    /// </summary>
    public async Task EndDeviceProcessAsync(string token, string deviceId, DeviceProcess process, CancellationToken ct = default)
    {
        var node = await SendAsync(HttpMethod.Post, $"/api/devices/{DeviceGuid(deviceId):D}/processes/kill", token, DeviceProcesses.KillBody(process), ct).ConfigureAwait(false);
        if (node?["ok"]?.GetValueKind() == JsonValueKind.False)
        {
            var error = node["error"]?.GetValueKind() == JsonValueKind.String ? node["error"]!.GetValue<string>() : "";
            throw new GatewayException(GatewayErrorKind.Http, 422, error, error.Length > 0 ? error : L.T("Sunucudan beklenmeyen yanıt."));
        }
    }

    // ---- Konteynerler and Servisler screens (agent devices and shared SSH servers) ----

    private static string SubjectPath(DeviceSubject subject) => subject.BasePath ?? throw InvalidRequest();

    private static GatewayException BadReply() =>
        new(GatewayErrorKind.Network, 0, "bad_response", L.T("Sunucudan beklenmeyen yanıt."));

    /// <summary>
    /// Konteynerler: the subject's Docker containers (viewer and up). 409
    /// device_offline / connector_offline, 404 an SSH server not found or not
    /// shared, 422 the device's own sentence (no Docker, not Linux).
    /// </summary>
    public async Task<DeviceContainerList> ContainersAsync(string token, DeviceSubject subject, CancellationToken ct = default) =>
        DeviceContainers.Parse(await SendAsync(HttpMethod.Get, SubjectPath(subject) + "/containers", token, null, ct).ConfigureAwait(false))
        ?? throw BadReply();

    /// <summary>A container's last <paramref name="tail"/> log lines (viewer and up; secrets already masked).</summary>
    public async Task<ContainerLogs> ContainerLogsAsync(string token, DeviceSubject subject, string daemon, string containerId, int tail, CancellationToken ct = default) =>
        DeviceContainers.ParseLogs(await SendAsync(HttpMethod.Get, SubjectPath(subject) + "/containers/logs" + DeviceContainers.LogsQuery(daemon, containerId, tail), token, null, ct).ConfigureAwait(false))
        ?? throw BadReply();

    /// <summary>
    /// Starts, stops or restarts a listed container (admin or owner; 403
    /// otherwise). A refusal (e.g. WECOMMANDER's own containers, an SSH server
    /// shared read-only) is a 422 with the server's own sentence.
    /// </summary>
    public async Task<ContainerActionResult> ContainerActionAsync(string token, DeviceSubject subject, string daemon, DockerContainer container, ContainerAction action, CancellationToken ct = default) =>
        DeviceContainers.ParseAction(
            await SendAsync(HttpMethod.Post, SubjectPath(subject) + "/containers/action", token, DeviceContainers.ActionBody(daemon, container, action), ct).ConfigureAwait(false),
            container.Name);

    // ---- Test ortamları screen (agent devices; Core/DeviceSandboxes.cs) ----

    /// <summary>
    /// The device's sandboxes and the plan's limits (viewer and up). A device
    /// without the sandbox service answers enabled:false; 409 device_offline.
    /// </summary>
    public async Task<SandboxList> SandboxesAsync(string token, string deviceId, CancellationToken ct = default) =>
        DeviceSandboxes.Parse(await SendAsync(HttpMethod.Get, DeviceSandboxes.ListPath(deviceId) ?? throw InvalidRequest(), token, null, ct).ConfigureAwait(false))
        ?? throw BadReply();

    /// <summary>The disks the device offers for a new sandbox (viewer and up); all of them, <see cref="DeviceSandboxes.Usable"/> picks.</summary>
    public async Task<List<SandboxStorage>> SandboxStorageAsync(string token, string deviceId, CancellationToken ct = default) =>
        DeviceSandboxes.ParseStorage(await SendAsync(HttpMethod.Get, DeviceSandboxes.StoragePath(deviceId) ?? throw InvalidRequest(), token, null, ct).ConfigureAwait(false))
        ?? throw BadReply();

    /// <summary>Creates a sandbox (admin; the click is the approval). 409 sandbox_limit_reached / sandbox_disk_limit; 422 the device's own sentence.</summary>
    public async Task CreateSandboxAsync(string token, string deviceId, string name, string image, string storageRoot, string size, string network, CancellationToken ct = default) =>
        DeviceSandboxes.CheckReply(await SendAsync(HttpMethod.Post, DeviceSandboxes.ListPath(deviceId) ?? throw InvalidRequest(), token,
            DeviceSandboxes.CreateBody(name, image, storageRoot, size, network), ct).ConfigureAwait(false));

    /// <summary>Starts or stops (operator), resets or deletes (admin) a sandbox; the click is the approval.</summary>
    public async Task SandboxActionAsync(string token, string deviceId, string sandboxId, SandboxAction action, CancellationToken ct = default) =>
        DeviceSandboxes.CheckReply(await SendAsync(HttpMethod.Post, DeviceSandboxes.ActionPath(deviceId, sandboxId, action) ?? throw InvalidRequest(), token, new JsonObject(), ct).ConfigureAwait(false));

    /// <summary>
    /// Starts the one-click sandbox install on a Windows or macOS device (admin;
    /// the click is the approval). 202 {taskId, startedAt}; 409 device_offline /
    /// install_not_supported / already_enabled; 422 the agent's own sentence.
    /// </summary>
    public async Task<SandboxInstallStart> StartSandboxInstallAsync(string token, string deviceId, CancellationToken ct = default) =>
        DeviceSandboxes.ParseInstallStart(await SendAsync(HttpMethod.Post, DeviceSandboxes.InstallPath(deviceId) ?? throw InvalidRequest(), token, new JsonObject(), ct).ConfigureAwait(false))
        ?? throw BadReply();

    /// <summary>How the install task is going (admin); 422 "task not found" when the agent no longer knows it.</summary>
    public async Task<SandboxInstallStatus> SandboxInstallStatusAsync(string token, string deviceId, string taskId, CancellationToken ct = default) =>
        DeviceSandboxes.ParseInstallStatus(await SendAsync(HttpMethod.Get, DeviceSandboxes.InstallStatusPath(deviceId, taskId) ?? throw InvalidRequest(), token, null, ct).ConfigureAwait(false))
        ?? throw BadReply();

    /// <summary>Lets AI run commands inside the sandbox without a per-command approval, or not (admin; a signed-in person only).</summary>
    public async Task SetSandboxAutonomyAsync(string token, string sandboxId, string autonomy, CancellationToken ct = default) =>
        await SendAsync(HttpMethod.Put, DeviceSandboxes.AutonomyPath(sandboxId) ?? throw InvalidRequest(), token, DeviceSandboxes.AutonomyBody(autonomy), ct).ConfigureAwait(false);

    /// <summary>Servisler: the subject's systemd services (viewer and up); errors as <see cref="ContainersAsync"/>.</summary>
    public async Task<DeviceServiceList> ServicesAsync(string token, DeviceSubject subject, CancellationToken ct = default) =>
        DeviceServices.Parse(await SendAsync(HttpMethod.Get, SubjectPath(subject) + "/services", token, null, ct).ConfigureAwait(false))
        ?? throw BadReply();

    /// <summary>A unit's journal lines, oldest first (viewer and up; secrets already masked). 422 when the agent's (or the SSH server's) system logs are off; errors as <see cref="ContainersAsync"/>.</summary>
    public async Task<ServiceLogs> ServiceLogsAsync(string token, DeviceSubject subject, string unit, int sinceMinutes, string? level, int limit = DeviceServices.DefaultLogLimit, CancellationToken ct = default) =>
        DeviceServices.ParseLogs(await SendAsync(HttpMethod.Get, SubjectPath(subject) + "/services/logs" + DeviceServices.LogsQuery(unit, sinceMinutes, limit, level), token, null, ct).ConfigureAwait(false))
        ?? throw BadReply();

    /// <summary>
    /// Starts, stops, restarts, enables or disables a listed unit (admin or
    /// owner; 403 otherwise). A refusal (a protected unit, no root, an SSH
    /// server shared read-only) is a 422 with the server's own sentence.
    /// </summary>
    public async Task<ServiceActionResult> ServiceActionAsync(string token, DeviceSubject subject, SystemdService service, ServiceAction action, CancellationToken ct = default) =>
        DeviceServices.ParseAction(
            await SendAsync(HttpMethod.Post, SubjectPath(subject) + "/services/action", token, DeviceServices.ActionBody(service, action), ct).ConfigureAwait(false),
            service.Unit, action);

    /// <summary>
    /// Ağ ve güvenlik: the subject's listening ports and firewall (viewer and up;
    /// read-only). A part the machine could not read comes back as its error;
    /// 409 device_offline / connector_offline and agent_update_required as the other screens.
    /// </summary>
    public async Task<NetworkReport> NetworkAsync(string token, DeviceSubject subject, CancellationToken ct = default) =>
        DeviceNetwork.ParseNetwork(await SendAsync(HttpMethod.Get, SubjectPath(subject) + "/network", token, null, ct).ConfigureAwait(false))
        ?? throw BadReply();

    /// <summary>Ağ ve güvenlik: the subject's security checks (viewer and up; read-only); errors as <see cref="NetworkAsync"/>.</summary>
    public async Task<SecuritySummary> SecurityAsync(string token, DeviceSubject subject, CancellationToken ct = default) =>
        DeviceNetwork.ParseSecurity(await SendAsync(HttpMethod.Get, SubjectPath(subject) + "/security", token, null, ct).ConfigureAwait(false))
        ?? throw BadReply();

    /// <summary>"Çöz" for a full disk: what can be safely freed on an agent device (Linux or Windows; viewer and up).</summary>
    public async Task<CleanupScan> CleanupScanAsync(string token, string deviceId, CancellationToken ct = default) =>
        Read<CleanupScan>(await SendAsync(HttpMethod.Get, $"/api/devices/{Uri.EscapeDataString(deviceId)}/cleanup", token, null, ct).ConfigureAwait(false));

    /// <summary>Cleans the chosen categories (admin or owner; the click is the approval of this one cleanup).</summary>
    public async Task<List<CleanupResult>> CleanupRunAsync(string token, string deviceId, IEnumerable<string> ids, CancellationToken ct = default)
    {
        var reply = await SendAsync(HttpMethod.Post, $"/api/devices/{Uri.EscapeDataString(deviceId)}/cleanup", token, new { ids = ids.ToList() }, ct).ConfigureAwait(false);
        return reply?["data"].Deserialize<List<CleanupResult>>(Web) ?? [];
    }

    // The agent-device forms (a device id).

    public Task<DeviceContainerList> DeviceContainersAsync(string token, string deviceId, CancellationToken ct = default) =>
        ContainersAsync(token, DeviceSubject.Device(deviceId, ""), ct);

    public Task<ContainerLogs> DeviceContainerLogsAsync(string token, string deviceId, string daemon, string containerId, int tail, CancellationToken ct = default) =>
        ContainerLogsAsync(token, DeviceSubject.Device(deviceId, ""), daemon, containerId, tail, ct);

    public Task<ContainerActionResult> DeviceContainerActionAsync(string token, string deviceId, string daemon, DockerContainer container, ContainerAction action, CancellationToken ct = default) =>
        ContainerActionAsync(token, DeviceSubject.Device(deviceId, ""), daemon, container, action, ct);

    public Task<DeviceServiceList> DeviceServicesAsync(string token, string deviceId, CancellationToken ct = default) =>
        ServicesAsync(token, DeviceSubject.Device(deviceId, ""), ct);

    public Task<ServiceLogs> DeviceServiceLogsAsync(string token, string deviceId, string unit, int sinceMinutes, string? level, int limit = DeviceServices.DefaultLogLimit, CancellationToken ct = default) =>
        ServiceLogsAsync(token, DeviceSubject.Device(deviceId, ""), unit, sinceMinutes, level, limit, ct);

    /// <summary>
    /// Yeniden başlat / Kapat (admin): the click and the typed name are the
    /// approval. Returns the operation the gateway now follows.
    /// </summary>
    public async Task<PowerOperation?> PowerAsync(string token, DeviceSubject subject, PowerAction action, string confirmName, int delaySeconds, CancellationToken ct = default) =>
        MachinePower.Parse(await SendAsync(HttpMethod.Post, SubjectPath(subject) + "/power", token, MachinePower.Body(action, confirmName, delaySeconds), ct).ConfigureAwait(false));

    public Task<ServiceActionResult> DeviceServiceActionAsync(string token, string deviceId, SystemdService service, ServiceAction action, CancellationToken ct = default) =>
        ServiceActionAsync(token, DeviceSubject.Device(deviceId, ""), service, action, ct);

    // ---- Dosyalar and Terminal screens (agent devices and shared SSH servers) ----
    // The gateway serves the same routes and replies under /api/devices/{id}
    // and /api/ssh-targets/{target_id}. An SSH server adds 409 connector_offline
    // (the computer that reaches it is not connected), 403 readonly_preset (a
    // change or a shell on a server shared read-only) and 413 file_too_large
    // (over 1 MiB); DeviceSubject.SshErrorText and DeviceFiles.Error say them.

    private static GatewayException Unexpected() =>
        new(GatewayErrorKind.Network, 0, "bad_response", L.T("Sunucudan beklenmeyen yanıt."));

    /// <summary>A 200 that still says <c>ok:false</c> is a failure with the device's text.</summary>
    private static JsonNode? Ok(JsonNode? node)
    {
        if (node?["ok"]?.GetValueKind() == JsonValueKind.False)
        {
            var error = node["error"]?.GetValueKind() == JsonValueKind.String ? node["error"]!.GetValue<string>() : "";
            var message = node["message"]?.GetValueKind() == JsonValueKind.String ? node["message"]!.GetValue<string>() : null;
            throw new GatewayException(GatewayErrorKind.Http, 422, error, error.Length > 0 ? error : L.T("Sunucudan beklenmeyen yanıt."), message);
        }
        return node;
    }

    private static DeviceSubject ForDevice(string deviceId) => DeviceSubject.Device(deviceId, "");

    /// <summary>Dosyalar start screen: the allowed folders (an SSH server: its home and "/") and whether files may be changed (viewer and up).</summary>
    public async Task<DeviceFileRoots> FileRootsAsync(string token, DeviceSubject subject, CancellationToken ct = default) =>
        DeviceFiles.ParseRoots(Ok(await SendAsync(HttpMethod.Get, SubjectPath(subject) + "/files", token, null, ct).ConfigureAwait(false))) ?? throw Unexpected();

    /// <summary>A folder's entries, folders first (viewer and up). Above an allowed folder the device refuses (422).</summary>
    public async Task<DeviceFileListing> FilesAsync(string token, DeviceSubject subject, string path, CancellationToken ct = default) =>
        DeviceFiles.ParseListing(Ok(await SendAsync(HttpMethod.Get, SubjectPath(subject) + "/files?path=" + Uri.EscapeDataString(path), token, null, ct).ConfigureAwait(false)), path) ?? throw Unexpected();

    /// <summary>Opens a file (2 MiB at most on a device, 1 MiB on an SSH server) with its SHA-256 (viewer and up).</summary>
    public async Task<DeviceFileContent> FileReadAsync(string token, DeviceSubject subject, string path, CancellationToken ct = default) =>
        DeviceFiles.ParseContent(Ok(await SendAsync(HttpMethod.Get, SubjectPath(subject) + "/files/content?path=" + Uri.EscapeDataString(path), token, null, ct).ConfigureAwait(false))) ?? throw Unexpected();

    /// <summary>
    /// Saves a file (operator and up). With <paramref name="expectedSha256"/> the
    /// device refuses a file changed since it was opened (422 file_changed_since_read).
    /// Returns the saved bytes' SHA-256 for the next save.
    /// </summary>
    public async Task<string> FileWriteAsync(string token, DeviceSubject subject, string path, byte[] content, string? expectedSha256, CancellationToken ct = default)
    {
        Ok(await SendAsync(HttpMethod.Put, SubjectPath(subject) + "/files/content", token, DeviceFiles.WriteBody(path, content, expectedSha256), ct).ConfigureAwait(false));
        return DeviceFiles.Sha256(content);
    }

    /// <summary>Yeni klasör (operator and up).</summary>
    public async Task FileMkdirAsync(string token, DeviceSubject subject, string path, CancellationToken ct = default) =>
        Ok(await SendAsync(HttpMethod.Post, SubjectPath(subject) + "/files/mkdir", token, new JsonObject { ["path"] = path }, ct).ConfigureAwait(false));

    /// <summary>Yeniden adlandır (operator and up).</summary>
    public async Task FileMoveAsync(string token, DeviceSubject subject, string source, string destination, CancellationToken ct = default) =>
        Ok(await SendAsync(HttpMethod.Post, SubjectPath(subject) + "/files/move", token, new JsonObject { ["source"] = source, ["destination"] = destination }, ct).ConfigureAwait(false));

    /// <summary>Sil (admin and up); a folder goes with what is in it when <paramref name="recursive"/>.</summary>
    public async Task FileDeleteAsync(string token, DeviceSubject subject, string path, bool recursive, CancellationToken ct = default) =>
        Ok(await SendAsync(HttpMethod.Post, SubjectPath(subject) + "/files/delete", token, new JsonObject { ["path"] = path, ["recursive"] = recursive }, ct).ConfigureAwait(false));

    /// <summary>Starts a shell (admin and up; an SSH server's runs as its SSH user); returns its session id.</summary>
    public async Task<string> TerminalStartAsync(string token, DeviceSubject subject, int cols, int rows, CancellationToken ct = default) =>
        DeviceTerminal.ParseStart(Ok(await SendAsync(HttpMethod.Post, SubjectPath(subject) + "/terminal", token, DeviceTerminal.SizeBody(cols, rows), ct).ConfigureAwait(false))) ?? throw Unexpected();

    /// <summary>The shell's output since the last read (at most 64 KiB; <see cref="TerminalChunk.RemainingBytes"/> says more waits).</summary>
    public async Task<TerminalChunk> TerminalReadAsync(string token, DeviceSubject subject, string sessionId, CancellationToken ct = default) =>
        DeviceTerminal.ParseChunk(Ok(await SendAsync(HttpMethod.Get, $"{SubjectPath(subject)}/terminal/{Uuid(sessionId)}", token, null, ct).ConfigureAwait(false))) ?? throw Unexpected();

    /// <summary>Keystrokes for the shell (64 KiB of base64 at most).</summary>
    public async Task TerminalInputAsync(string token, DeviceSubject subject, string sessionId, byte[] data, CancellationToken ct = default) =>
        Ok(await SendAsync(HttpMethod.Post, $"{SubjectPath(subject)}/terminal/{Uuid(sessionId)}/input", token, new JsonObject { ["dataBase64"] = Convert.ToBase64String(data) }, ct).ConfigureAwait(false));

    public async Task TerminalResizeAsync(string token, DeviceSubject subject, string sessionId, int cols, int rows, CancellationToken ct = default) =>
        Ok(await SendAsync(HttpMethod.Post, $"{SubjectPath(subject)}/terminal/{Uuid(sessionId)}/resize", token, DeviceTerminal.SizeBody(cols, rows), ct).ConfigureAwait(false));

    /// <summary>Ends the shell (the window closed).</summary>
    public async Task TerminalStopAsync(string token, DeviceSubject subject, string sessionId, CancellationToken ct = default) =>
        Ok(await SendAsync(HttpMethod.Delete, $"{SubjectPath(subject)}/terminal/{Uuid(sessionId)}", token, null, ct).ConfigureAwait(false));

    // The agent-device forms (a device id).

    public Task<DeviceFileRoots> DeviceFileRootsAsync(string token, string deviceId, CancellationToken ct = default) =>
        FileRootsAsync(token, ForDevice(deviceId), ct);

    public Task<DeviceFileListing> DeviceFilesAsync(string token, string deviceId, string path, CancellationToken ct = default) =>
        FilesAsync(token, ForDevice(deviceId), path, ct);

    public Task<DeviceFileContent> DeviceFileReadAsync(string token, string deviceId, string path, CancellationToken ct = default) =>
        FileReadAsync(token, ForDevice(deviceId), path, ct);

    public Task<string> DeviceFileWriteAsync(string token, string deviceId, string path, byte[] content, string? expectedSha256, CancellationToken ct = default) =>
        FileWriteAsync(token, ForDevice(deviceId), path, content, expectedSha256, ct);

    public Task DeviceFileMkdirAsync(string token, string deviceId, string path, CancellationToken ct = default) =>
        FileMkdirAsync(token, ForDevice(deviceId), path, ct);

    public Task DeviceFileMoveAsync(string token, string deviceId, string source, string destination, CancellationToken ct = default) =>
        FileMoveAsync(token, ForDevice(deviceId), source, destination, ct);

    public Task DeviceFileDeleteAsync(string token, string deviceId, string path, bool recursive, CancellationToken ct = default) =>
        FileDeleteAsync(token, ForDevice(deviceId), path, recursive, ct);

    public Task<string> DeviceTerminalStartAsync(string token, string deviceId, int cols, int rows, CancellationToken ct = default) =>
        TerminalStartAsync(token, ForDevice(deviceId), cols, rows, ct);

    public Task<TerminalChunk> DeviceTerminalReadAsync(string token, string deviceId, string sessionId, CancellationToken ct = default) =>
        TerminalReadAsync(token, ForDevice(deviceId), sessionId, ct);

    public Task DeviceTerminalInputAsync(string token, string deviceId, string sessionId, byte[] data, CancellationToken ct = default) =>
        TerminalInputAsync(token, ForDevice(deviceId), sessionId, data, ct);

    public Task DeviceTerminalResizeAsync(string token, string deviceId, string sessionId, int cols, int rows, CancellationToken ct = default) =>
        TerminalResizeAsync(token, ForDevice(deviceId), sessionId, cols, rows, ct);

    public Task DeviceTerminalStopAsync(string token, string deviceId, string sessionId, CancellationToken ct = default) =>
        TerminalStopAsync(token, ForDevice(deviceId), sessionId, ct);

    /// <summary>This app's own update progress for its device (downloading, installing, restarting, failed). Callers ignore failures.</summary>
    public async Task ReportUpdateProgressAsync(string token, string deviceId, string stage, int? percent, string? message, CancellationToken ct = default)
    {
        var body = new JsonObject { ["stage"] = stage };
        if (percent is { } p) body["percent"] = p;
        if (!string.IsNullOrEmpty(message)) body["message"] = message;
        await SendAsync(HttpMethod.Post, $"/api/devices/{DeviceGuid(deviceId):D}/update-progress", token, body, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// How this app was installed, for "Güncelleme var" on its own device:
    /// <c>{"store":true|false,"storeUpdateAvailable":true|false|null}</c>
    /// (null: not a Store copy, or the Store could not be asked). Callers ignore failures.
    /// </summary>
    public async Task ReportAppInfoAsync(string token, string deviceId, bool store, bool? storeUpdateAvailable, CancellationToken ct = default)
    {
        var body = new JsonObject { ["store"] = store, ["storeUpdateAvailable"] = storeUpdateAvailable };
        await SendAsync(HttpMethod.Post, $"/api/devices/{DeviceGuid(deviceId):D}/app-info", token, body, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Canlı Akış (admin or owner): the lines after <paramref name="after"/>.
    /// With <paramref name="wait"/> the server holds the call up to ~25 s until
    /// a line comes, so the HttpClient's timeout must be longer (LiveFormat.HttpTimeout).
    /// </summary>
    public async Task<LiveReply> LiveActivityAsync(string token, long after, bool wait = true, CancellationToken ct = default) =>
        Read<LiveReply>(await SendAsync(HttpMethod.Get,
            "/api/live/activity?after=" + Math.Max(0, after).ToString(System.Globalization.CultureInfo.InvariantCulture) + (wait ? "&wait=1" : ""),
            token, null, ct).ConfigureAwait(false));

    public async Task<TeamState> TeamAsync(string token, CancellationToken ct = default) =>
        Read<TeamState>(await SendAsync(HttpMethod.Get, "/api/center/team", token, null, ct).ConfigureAwait(false));

    public async Task PutTeamKeyAsync(string token, string publicKey, CancellationToken ct = default) =>
        await SendAsync(HttpMethod.Put, "/api/center/team/key", token, new { publicKey }, ct).ConfigureAwait(false);

    public async Task PutWrappedKeyAsync(string token, string centerId, string wrappedKey, CancellationToken ct = default) =>
        await SendAsync(HttpMethod.Put, "/api/center/team/wrapped-key", token, new { centerId, wrappedKey }, ct).ConfigureAwait(false);

    public async Task<(bool Accepted, LibraryState State)> PutTeamLibraryAsync(string token, long baseRevision, string envelope, CancellationToken ct = default)
    {
        try
        {
            var node = await SendAsync(HttpMethod.Put, "/api/center/team/library", token, new { baseRevision, envelope }, ct).ConfigureAwait(false);
            return (true, new LibraryState(node?["revision"]?.GetValue<long>() ?? baseRevision + 1, envelope));
        }
        catch (GatewayException e) when (e.Status == 409)
        {
            var team = await TeamAsync(token, ct).ConfigureAwait(false);
            return (false, new LibraryState(team.Revision, team.Envelope));
        }
    }

    // ---- Alarmlar (server-side alerts; viewers read and acknowledge, admins change rules and mutes) ----

    /// <summary>GET /api/alerts with the path of <see cref="Alerts.ListPath"/> or <see cref="AlertPoller.NextPath"/>.</summary>
    public async Task<AlertList> AlertsAsync(string token, string path, CancellationToken ct = default) =>
        Read<AlertList>(await SendAsync(HttpMethod.Get, path, token, null, ct).ConfigureAwait(false));

    public async Task<AlertItem> AlertAsync(string token, string id, CancellationToken ct = default) =>
        Read<AlertItem>(await SendAsync(HttpMethod.Get, "/api/alerts/" + Uuid(id), token, null, ct).ConfigureAwait(false));

    /// <summary>"Ayrıntılar": the read-only evidence bundle of one alert (GET /api/alerts/{id}/context).</summary>
    public async Task<IncidentContext> AlertContextAsync(string token, string id, int? minutes = null, CancellationToken ct = default) =>
        (await SendAsync(HttpMethod.Get, IncidentContexts.Path(Uuid(id), minutes), token, null, ct).ConfigureAwait(false)) is JsonObject o
            ? IncidentContexts.From(o)
            : throw new GatewayException(GatewayErrorKind.Network, 0, "bad_response", L.T("Sunucudan beklenmeyen yanıt."));

    /// <summary>
    /// "Geçmiş" (INF-15): the metric history of an agent device or a shared SSH
    /// server over one of <see cref="MetricHistories.Ranges"/> (viewer and up).
    /// 400 invalid_range; 404 an unknown or foreign id (or an older server).
    /// </summary>
    public async Task<MetricHistory> MetricHistoryAsync(string token, DeviceSubject subject, string range, CancellationToken ct = default) =>
        (await SendAsync(HttpMethod.Get, MetricHistories.Path(subject, range) ?? throw InvalidRequest(), token, null, ct).ConfigureAwait(false)) is JsonObject o
            ? MetricHistories.From(o)
            : throw BadReply();

    /// <summary>
    /// İşlemler (V2 B03): the newest approved operations, of one device or SSH
    /// server when <paramref name="deviceId"/> is given (viewer and up).
    /// 404 without a code: a server from before the operations routes.
    /// </summary>
    public async Task<OperationPage> OperationsAsync(string token, string? deviceId = null, CancellationToken ct = default) =>
        (await SendAsync(HttpMethod.Get, Operations.ListPath(deviceId), token, null, ct).ConfigureAwait(false)) is JsonObject o
            ? Operations.From(o)
            : throw BadReply();

    /// <summary>One operation with the server's explanation and (operator and up) its result. 404 operation_not_found.</summary>
    public async Task<OperationItem> OperationAsync(string token, string id, CancellationToken ct = default) =>
        (await SendAsync(HttpMethod.Get, Operations.ItemPath(id) ?? throw InvalidRequest(), token, null, ct).ConfigureAwait(false)) is JsonObject o
        && Operations.Detail(o) is { } item
            ? item
            : throw BadReply();

    /// <summary>
    /// "Eski kaydı kaldır": revokes a device record (admin). From the app the
    /// server refuses a connected device (409 device_online: "Bu cihaz yeniden
    /// bağlandı; kaldırılmadı.").
    /// </summary>
    public async Task RevokeDeviceAsync(string token, string deviceId, CancellationToken ct = default) =>
        await SendAsync(HttpMethod.Post, $"/api/devices/{DeviceGuid(deviceId):D}/revoke", token, new JsonObject(), ct).ConfigureAwait(false);

    /// <summary>
    /// AI device-removal proposals (Öneriler): open and recent ones, and whether
    /// this person may approve. A server without the route (404, no code) gives an empty page.
    /// </summary>
    public async Task<DeviceRemovalPage> DeviceRemovalsAsync(string token, CancellationToken ct = default)
    {
        try
        {
            return (await SendAsync(HttpMethod.Get, DeviceRemovals.ListPath, token, null, ct).ConfigureAwait(false)) is JsonObject o
                ? DeviceRemovals.From(o)
                : throw BadReply();
        }
        catch (GatewayException e) when (e.Status == 404 && e.Code.Length == 0) { return DeviceRemovalPage.Empty; }
    }

    /// <summary>"Onayla ve kaldır" (admin, a person only). 409 device_online: it connected again and stays.</summary>
    public async Task ApproveDeviceRemovalAsync(string token, string id, CancellationToken ct = default) =>
        await SendAsync(HttpMethod.Post, DeviceRemovals.ActionPath(id, "approve") ?? throw InvalidRequest(), token, new JsonObject(), ct).ConfigureAwait(false);

    /// <summary>"Reddet", with an optional reason (operator, a person only).</summary>
    public async Task RejectDeviceRemovalAsync(string token, string id, string? reason, CancellationToken ct = default) =>
        await SendAsync(HttpMethod.Post, DeviceRemovals.ActionPath(id, "reject") ?? throw InvalidRequest(), token, DeviceRemovals.RejectBody(reason), ct).ConfigureAwait(false);

    /// <summary>Öneriler (P6b): the newest AI remediation proposals and how many wait for a decision (viewer and up).</summary>
    /// <paramref name="deviceId"/>: one device's proposals only (the device card's Öneriler).
    public async Task<RemediationPage> RemediationsAsync(string token, string? deviceId = null, CancellationToken ct = default) =>
        (await SendAsync(HttpMethod.Get, Remediations.ListPath(deviceId), token, null, ct).ConfigureAwait(false)) is JsonObject o
            ? Remediations.From(o)
            : throw BadReply();

    /// <summary>One proposal with its steps, checks, results and stepsHash. 404 remediation_not_found.</summary>
    public async Task<RemediationItem> RemediationAsync(string token, string id, CancellationToken ct = default) =>
        await RemediationCallAsync(HttpMethod.Get, Remediations.ItemPath(id), token, null, ct).ConfigureAwait(false);

    /// <summary>
    /// Onayla: sends back the stepsHash of <paramref name="seen"/>, the detail the
    /// person looked at (admin, a person only). 409 steps_hash_mismatch when the
    /// steps changed, remediation_expired, remediation_not_pending.
    /// </summary>
    public async Task<RemediationItem> ApproveRemediationAsync(string token, RemediationItem seen, CancellationToken ct = default) =>
        await RemediationCallAsync(HttpMethod.Post, Remediations.ActionPath(seen.Id, "approve"), token,
            Remediations.ApproveBody(seen) ?? throw InvalidRequest(), ct).ConfigureAwait(false);

    /// <summary>Reddet, with an optional reason (operator, a person only).</summary>
    public async Task<RemediationItem> RejectRemediationAsync(string token, string id, string? reason, CancellationToken ct = default) =>
        await RemediationCallAsync(HttpMethod.Post, Remediations.ActionPath(id, "reject"), token, Remediations.RejectBody(reason), ct).ConfigureAwait(false);

    /// <summary>İptal: no further step starts (operator). 409 remediation_not_cancellable.</summary>
    public async Task<RemediationItem> CancelRemediationAsync(string token, string id, CancellationToken ct = default) =>
        await RemediationCallAsync(HttpMethod.Post, Remediations.ActionPath(id, "cancel"), token, new JsonObject(), ct).ConfigureAwait(false);

    private async Task<RemediationItem> RemediationCallAsync(HttpMethod method, string? path, string token, object? body, CancellationToken ct) =>
        (await SendAsync(method, path ?? throw InvalidRequest(), token, body, ct).ConfigureAwait(false)) is JsonObject o
        && Remediations.Detail(o) is { } item
            ? item
            : throw BadReply();

    /// <summary>
    /// "Günlüğü sıfırla" (P6b): moves the corrupt operation journal aside and starts
    /// a fresh one (operator, a person only). 409 agent_update_required, device_offline,
    /// journal_not_corrupt; 422 with the agent's error. Returns where the old file went.
    /// </summary>
    public async Task<string?> ResetOperationJournalAsync(string token, string deviceId, CancellationToken ct = default) =>
        (await SendAsync(HttpMethod.Post, OperationJournal.ResetPath(deviceId) ?? throw InvalidRequest(), token, new JsonObject(), ct).ConfigureAwait(false))?["movedTo"] is JsonValue v
        && v.GetValueKind() == JsonValueKind.String ? v.GetValue<string>() : null;

    /// <summary>"Onayla": someone is on it (changes nothing on the machine). 409 already_resolved.</summary>
    public async Task<AlertItem> AcknowledgeAlertAsync(string token, string id, CancellationToken ct = default) =>
        Read<AlertItem>(await SendAsync(HttpMethod.Post, $"/api/alerts/{Uuid(id)}/acknowledge", token, new { }, ct).ConfigureAwait(false));

    /// <summary>"Yapay zekâma bırak": marks the alert for the person's AI over MCP (alerts_list ai_requested) and acknowledges it. 409 already_resolved.</summary>
    public async Task<AlertItem> HandAlertToAiAsync(string token, string id, CancellationToken ct = default) =>
        Read<AlertItem>(await SendAsync(HttpMethod.Post, $"/api/alerts/{Uuid(id)}/ai-request", token, new { }, ct).ConfigureAwait(false));

    public async Task<AlertSettings> AlertSettingsAsync(string token, CancellationToken ct = default) =>
        Read<AlertSettings>(await SendAsync(HttpMethod.Get, "/api/alert-settings", token, null, ct).ConfigureAwait(false));

    /// <summary>Admin: a body from <see cref="Alerts.RuleBody"/> or <see cref="Alerts.ResetBody"/>.</summary>
    public async Task PutAlertRuleAsync(string token, JsonObject body, CancellationToken ct = default) =>
        await SendAsync(HttpMethod.Put, "/api/alert-settings/rules", token, body, ct).ConfigureAwait(false);

    /// <summary>Admin: a body from <see cref="Alerts.MuteBody"/>.</summary>
    public async Task AddAlertMuteAsync(string token, JsonObject body, CancellationToken ct = default) =>
        await SendAsync(HttpMethod.Post, "/api/alert-settings/mutes", token, body, ct).ConfigureAwait(false);

    public async Task RemoveAlertMuteAsync(string token, string id, CancellationToken ct = default) =>
        await SendAsync(HttpMethod.Delete, "/api/alert-settings/mutes/" + Uuid(id), token, null, ct).ConfigureAwait(false);

    /// <summary>The person's own: a body from <see cref="Alerts.PreferencesBody"/>.</summary>
    public async Task<AlertPreferences> PutAlertPreferencesAsync(string token, JsonObject body, CancellationToken ct = default) =>
        Read<AlertPreferences>(await SendAsync(HttpMethod.Put, "/api/alert-settings/preferences", token, body, ct).ConfigureAwait(false));

    // ---- Uç noktalar (endpoint checks; every member reads, owner/admin change and run them) ----

    public async Task<List<EndpointCheck>> EndpointChecksAsync(string token, CancellationToken ct = default) =>
        Read<EndpointCheckList>(await SendAsync(HttpMethod.Get, Endpoints.ListPath, token, null, ct).ConfigureAwait(false)).Checks;

    /// <summary>A body from <see cref="EndpointDraft.ToJson"/>; 400 invalid_check (with <see cref="GatewayException.Field"/>), target_not_public; 409 limit_reached.</summary>
    public async Task<EndpointCheck> CreateEndpointCheckAsync(string token, JsonObject body, CancellationToken ct = default) =>
        EndpointJson.Check((await SendAsync(HttpMethod.Post, Endpoints.ListPath, token, body, ct).ConfigureAwait(false))?["check"])
        ?? throw new GatewayException(GatewayErrorKind.Network, 0, "bad_response", L.T("Sunucudan beklenmeyen yanıt."));

    /// <summary>PATCH with the fields to change (the whole draft, or <see cref="Endpoints.EnabledBody"/>).</summary>
    public async Task<EndpointCheck> UpdateEndpointCheckAsync(string token, string id, JsonObject changes, CancellationToken ct = default) =>
        EndpointJson.Check((await SendAsync(HttpMethod.Patch, Endpoints.CheckPath(id), token, changes, ct).ConfigureAwait(false))?["check"])
        ?? throw new GatewayException(GatewayErrorKind.Network, 0, "bad_response", L.T("Sunucudan beklenmeyen yanıt."));

    public async Task DeleteEndpointCheckAsync(string token, string id, CancellationToken ct = default) =>
        await SendAsync(HttpMethod.Delete, Endpoints.CheckPath(id), token, null, ct).ConfigureAwait(false);

    /// <summary>Newest first, at most 500.</summary>
    public async Task<List<EndpointResult>> EndpointResultsAsync(string token, string id, int hours = 24, CancellationToken ct = default) =>
        Read<EndpointResultList>(await SendAsync(HttpMethod.Get, Endpoints.ResultsPath(id, hours), token, null, ct).ConfigureAwait(false)).Results;

    /// <summary>"Şimdi dene": runs the saved check now; the result is stored.</summary>
    public async Task<EndpointResult> RunEndpointCheckAsync(string token, string id, CancellationToken ct = default) =>
        EndpointJson.Result((await SendAsync(HttpMethod.Post, Endpoints.RunPath(id), token, new JsonObject(), ct).ConfigureAwait(false))?["result"])
        ?? throw new GatewayException(GatewayErrorKind.Network, 0, "bad_response", L.T("Sunucudan beklenmeyen yanıt."));

    /// <summary>The editor's "Dene": runs an unsaved check once; nothing is stored.</summary>
    public async Task<EndpointResult> TestEndpointCheckAsync(string token, JsonObject body, CancellationToken ct = default) =>
        EndpointJson.Result((await SendAsync(HttpMethod.Post, Endpoints.TestPath, token, body, ct).ConfigureAwait(false))?["result"])
        ?? throw new GatewayException(GatewayErrorKind.Network, 0, "bad_response", L.T("Sunucudan beklenmeyen yanıt."));

    // ---- WECOMMANDER scheduled tasks (owner/admin change them; viewer reads) ----

    public Task<List<ScheduledTask>> ScheduledTasksAsync(string token, CancellationToken ct = default) =>
        ItemsAsync<ScheduledTask>("/api/scheduled-tasks", token, ct);

    public async Task<ScheduledTask> CreateScheduledTaskAsync(string token, ScheduledTaskDraft draft, CancellationToken ct = default) =>
        Read<ScheduledTask>((await SendAsync(HttpMethod.Post, "/api/scheduled-tasks", token, draft.ToJson(), ct).ConfigureAwait(false))?["item"]);

    /// <summary>PATCH with only the fields to change (e.g. <c>{"enabled": false}</c>).</summary>
    public async Task<ScheduledTask> UpdateScheduledTaskAsync(string token, string id, JsonObject changes, CancellationToken ct = default) =>
        Read<ScheduledTask>((await SendAsync(HttpMethod.Patch, "/api/scheduled-tasks/" + Uuid(id), token, changes, ct).ConfigureAwait(false))?["item"]);

    public async Task DeleteScheduledTaskAsync(string token, string id, CancellationToken ct = default) =>
        await SendAsync(HttpMethod.Delete, "/api/scheduled-tasks/" + Uuid(id), token, null, ct).ConfigureAwait(false);

    /// <summary>Run now (trigger = manual); the run is queued on the server.</summary>
    public async Task<TaskRun> RunScheduledTaskAsync(string token, string id, CancellationToken ct = default) =>
        Read<TaskRun>((await SendAsync(HttpMethod.Post, $"/api/scheduled-tasks/{Uuid(id)}/run", token, new { }, ct).ConfigureAwait(false))?["run"]);

    public Task<List<TaskRun>> ScheduledTaskRunsAsync(string token, string id, int limit = 50, CancellationToken ct = default) =>
        ItemsAsync<TaskRun>($"/api/scheduled-tasks/{Uuid(id)}/runs?limit={Math.Clamp(limit, 1, 200)}", token, ct);

    /// <summary>The next five run times; an invalid schedule is a 400 whose <see cref="GatewayException.ServerMessage"/> says why.</summary>
    public async Task<List<DateTimeOffset>> PreviewScheduleAsync(string token, TaskSchedule schedule, string timezone, CancellationToken ct = default)
    {
        var node = await SendAsync(HttpMethod.Post, "/api/scheduled-tasks/preview", token,
            new JsonObject { ["schedule"] = schedule.ToJson(), ["timezone"] = timezone }, ct).ConfigureAwait(false);
        return node?["next"].Deserialize<List<DateTimeOffset>>(Web) ?? [];
    }

    /// <summary>Runs queued for saved SSH hosts of this Center, now marked running for it (lease 15 min).</summary>
    public Task<List<ClaimedRun>> ClaimScheduledRunsAsync(string token, CancellationToken ct = default) =>
        ItemsAsync<ClaimedRun>("/api/center/scheduled-runs/claim", token, ct);

    public async Task PostScheduledRunResultAsync(string token, string runId, ScheduledRunResult result, CancellationToken ct = default) =>
        await SendAsync(HttpMethod.Post, $"/api/center/scheduled-runs/{Uuid(runId)}/result", token, result.ToJson(), ct).ConfigureAwait(false);

    // ---- Hybrid Access H3: this computer as the connector for its shared SSH hosts ----

    public async Task PublishConnectorTargetsAsync(string token, JsonArray targets, CancellationToken ct = default) =>
        await SendAsync(HttpMethod.Put, "/api/center/connector/targets", token, new JsonObject { ["targets"] = targets.DeepClone() }, ct).ConfigureAwait(false);

    public async Task<List<ConnectorCall>> ClaimConnectorCallsAsync(string token, int waitMs, CancellationToken ct = default)
    {
        var node = await SendAsync(HttpMethod.Get, "/api/center/connector/claim?waitMs=" + Math.Clamp(waitMs, 0, 15_000), token, null, ct).ConfigureAwait(false);
        return (node?["items"] as JsonArray)?.Select(ConnectorCall.From).Where(c => c is not null).Select(c => c!).ToList() ?? [];
    }

    public async Task PostConnectorResultAsync(string token, string callId, JsonNode result, CancellationToken ct = default) =>
        await SendAsync(HttpMethod.Post, $"/api/center/connector/calls/{Uuid(callId)}/result", token, result.DeepClone(), ct).ConfigureAwait(false);

    /// <summary>Ids are uuids; anything else never reaches the URL.</summary>
    private static string Uuid(string id) => Guid.TryParse(id, out var guid)
        ? guid.ToString("D")
        : throw new GatewayException(GatewayErrorKind.Http, 400, "invalid_request", Texts.ForErrorCode("invalid_request", 400));

    // ---- S3 error reports ----

    /// <summary>Sends an error this app hit; the user's folder name is removed first.</summary>
    public async Task ReportErrorAsync(string token, string build, string message, string detail, CancellationToken ct = default) =>
        await SendAsync(HttpMethod.Post, "/api/center/errors", token, new
        {
            platform = "windows",
            build,
            message = ErrorText.Scrub(message, 2000),
            detail = ErrorText.Scrub(detail, 20000),
        }, ct).ConfigureAwait(false);

    // ---- A27 shared terminals ----

    public Task<List<ShareInfo>> SharesAsync(string token, CancellationToken ct = default) =>
        ItemsAsync<ShareInfo>("/api/center/shares", token, ct);

    public async Task<string> CreateShareAsync(string token, string title, CancellationToken ct = default) =>
        (await SendAsync(HttpMethod.Post, "/api/center/shares", token, new { title }, ct).ConfigureAwait(false))?["id"]?.GetValue<string>()
        ?? throw new GatewayException(GatewayErrorKind.Network, 0, "bad_response", L.T("Sunucudan beklenmeyen yanıt."));

    public async Task EndShareAsync(string token, string id, CancellationToken ct = default)
    {
        try { await SendAsync(HttpMethod.Delete, "/api/center/shares/" + id, token, null, ct).ConfigureAwait(false); }
        catch (GatewayException e) when (e.Status == 404) { }
    }

    /// <summary>The relay socket of a shared terminal.</summary>
    public Uri ShareSocketUri(string id, string role) =>
        new((_base.StartsWith("https://", StringComparison.OrdinalIgnoreCase) ? "wss://" + _base[8..] : "ws://" + _base.Replace("http://", "")) +
            $"/center/share?id={Uri.EscapeDataString(id)}&role={role}");
}

public sealed record LibraryState(long Revision, string? Envelope);

/// <summary>A27: a shared terminal of the workspace.</summary>
public sealed record ShareInfo(string Id, string Title, string HostEmail, int Guests, string CreatedAt);

/// <summary>A22: one app (Management Center) of a team member and whether it has the team key.</summary>
public sealed record TeamMember(string CenterId, string Email, string Role, string CenterName, string PublicKey, bool HasKey);

/// <summary>A22: the team as this app sees it.</summary>
public sealed record TeamState(string? OrganizationName, string Role, string? MyWrappedKey, List<TeamMember>? Members, long Revision, string? Envelope)
{
    /// <summary>Never null, whatever the server sent.</summary>
    public List<TeamMember> Members { get; init; } = Members ?? [];
    public bool CanEdit => Role is "operator" or "admin" or "owner";
}

/// <summary>Removes the user's folder name from error text before it leaves the computer.</summary>
public static class ErrorText
{
    public static string Scrub(string text, int max)
    {
        var profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var name = Environment.UserName;
        if (!string.IsNullOrEmpty(profile)) text = text.Replace(profile, Path.Combine(Path.GetDirectoryName(profile) ?? "", "…"), StringComparison.OrdinalIgnoreCase);
        if (name.Length >= 3) text = text.Replace("\\" + name + "\\", "\\…\\", StringComparison.OrdinalIgnoreCase);
        return text.Length <= max ? text : text[..max];
    }
}

/// <summary>A marketing message or survey from the console: csat (1–5), nps (0–10), announcement or tip.</summary>
public sealed record InAppMessage(string Id, string Kind, string Title, string Body, string? CtaLabel, string? CtaUrl);
