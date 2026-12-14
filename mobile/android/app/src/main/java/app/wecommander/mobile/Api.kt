package app.wecommander.mobile

import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.Base64

/**
 * The gateway as a Management Center sees it. Every call carries the center
 * token; the gateway lets it reach only approvals, autonomous mode, the
 * device list and /api/center/... (gateway/src/center-link.ts).
 */
class Api(base: String, private val token: String? = null) {
    val base: String = base.trim().trimEnd('/')

    sealed class Error(message: String) : Exception(message) {
        /** Token revoked or expired, or the person lost access. */
        object Unauthorized : Error("unauthorized")
        /**
         * [serverMessage]: the reply's `message` (a 400's validation text), when it has one.
         * [reason]: the reply's `code` when it also sends one (a shared SSH server's
         * `{ok:false, error:"<text>", code:"readonly_preset"}`), else "".
         */
        class Http(val status: Int, val code: String, val serverMessage: String? = null, val reason: String = "", val field: String? = null) :
            Error(code.ifEmpty { "http_$status" })
        class Network(detail: String) : Error(detail)
    }

    private fun request(method: String, path: String, body: JSONObject? = null, readTimeoutMs: Int = 20_000): JSONObject {
        val connection = try {
            (URL(base + path).openConnection() as HttpURLConnection)
        } catch (e: Exception) {
            throw Error.Network(e.message ?: "invalid address")
        }
        try {
            connection.requestMethod = method
            connection.connectTimeout = 15_000
            connection.readTimeout = readTimeoutMs
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("User-Agent", "wecommander-mobile/${BuildConfig.VERSION_NAME}")
            token?.let { connection.setRequestProperty("Authorization", "Bearer $it") }
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.outputStream.use { it.write(body.toString().toByteArray()) }
            }
            val status = connection.responseCode
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
            val json = runCatching { JSONObject(text) }.getOrDefault(JSONObject())
            if (status == 401) throw Error.Unauthorized
            if (status !in 200..299) {
                throw Error.Http(status, json.optString("error"), json.optNullable("message"), json.optNullable("code").orEmpty(), json.optNullable("field"))
            }
            return json
        } catch (e: Error) {
            throw e
        } catch (e: IOException) {
            throw Error.Network(e.message ?: e.javaClass.simpleName)
        } finally {
            connection.disconnect()
        }
    }

    // ---- sign-in (the same browser approval as the desktop apps) ----

    fun linkStart(name: String): LinkStart {
        val json = request("POST", "/api/center-link/start", JSONObject().put("name", name).put("platform", "android"))
        return LinkStart(
            json.getString("requestId"), json.getString("requestSecret"),
            json.getString("approveUrl"), json.optLong("expiresInSeconds", 600),
        )
    }

    /** "pending", "approved" (with the token), "expired" or "consumed". */
    fun linkPoll(id: String, secret: String): Pair<String, String?> {
        val json = request("POST", "/api/center-link/poll", JSONObject().put("requestId", id).put("requestSecret", secret))
        return json.getString("status") to json.optString("centerToken").ifEmpty { null }
    }

    fun me(): Me {
        val json = request("GET", "/api/center/me?platform=android&version=${BuildConfig.VERSION_NAME}")
        return Me(
            json.getString("name"), json.optString("email").ifEmpty { null },
            json.optString("role"), json.optString("organizationName").ifEmpty { null },
        )
    }

    fun disconnect() {
        request("POST", "/api/center/disconnect", JSONObject())
    }

    fun registerPush(token: String) {
        request("PUT", "/api/center/push", JSONObject().put("provider", "fcm").put("token", token))
    }

    /** "sent", or why the server could not send ("no_token", "push_off", "fcm_403_…"). */
    fun testPush(): String = request("POST", "/api/center/push/test").optString("result", "error")

    // ---- approvals ----

    fun pending(): List<Approval> =
        items(request("GET", "/api/approval-requests?status=pending&limit=100")).map(Approval::from)

    fun approval(id: String): Approval? {
        requireId(id)
        val item = request("GET", "/api/approval-requests/$id").optJSONObject("item") ?: return null
        return Approval.from(item)
    }

    fun decide(id: String, approve: Boolean) {
        requireId(id)
        request("POST", "/api/approval-requests/$id/${if (approve) "approve" else "deny"}", JSONObject())
    }

    // ---- devices and autonomous mode ----

    fun devices(): List<Device> =
        items(request("GET", "/api/devices")).map(Device::from).filter { it.revokedAt == null }

    /** İzleme: live health of every device (the server caches it a few seconds). */
    fun fleetHealth(): List<FleetItem> = parseFleetHealth(request("GET", "/api/fleet/health"))

    /**
     * Asks a device to update its agent. Returns the reply's status ("requested": the desktop app
     * there updates itself; "started": the Linux installer runs). 409 needs_root / device_offline
     * and 403 come as [Error.Http].
     */
    fun updateDevice(deviceId: String): String? {
        requireId(deviceId)
        return request("POST", "/api/devices/${deviceId.lowercase()}/update", JSONObject()).optNullable("status")
    }

    /**
     * "Eski kaydı kaldır": revokes an old record of a re-enrolled machine (the gateway's normal
     * revoke; admin). 409 device_online (it connected again) and 403 come as [Error.Http].
     */
    fun revokeDevice(deviceId: String) {
        requireId(deviceId)
        request("POST", "/api/devices/${deviceId.lowercase()}/revoke", JSONObject())
    }

    /**
     * Canlı Akış: a long poll (the gateway answers within ~25 s, at once when lines exist),
     * so this one call reads for up to 40 s. 403 (not admin/owner) comes as [Error.Http].
     */
    fun liveActivity(after: Long): LivePage =
        parseLivePage(request("GET", "/api/live/activity?after=${after.coerceAtLeast(0)}&wait=1", readTimeoutMs = LIVE_READ_TIMEOUT_MS))

    fun autonomy(): List<AutonomyItem> =
        items(request("GET", "/api/trust/autonomy")).map {
            AutonomyItem(it.getString("id"), it.optString("name"), it.optNullable("trustFullUntil") ?: it.optNullable("trust_full_until"))
        }

    /** Starting needs the account password; stopping never does. */
    fun setAutonomy(enable: Boolean, minutes: Int?, deviceIds: List<String>?, password: String?) {
        val body = JSONObject().put("enable", enable)
        if (enable) {
            body.put("minutes", minutes ?: JSONObject.NULL)
            body.put("currentPassword", password.orEmpty())
        }
        deviceIds?.let { body.put("deviceIds", JSONArray(it)) }
        request("POST", "/api/trust/autonomy", body)
    }

    // ---- Yapay zekâ yetkileri of a device or a shared SSH server (docs/AI_PERMISSIONS.md; AiPermissions.kt) ----
    // Widening needs the account password; 403 reauthentication_failed / forbidden come as [Error.Http].

    /** Shared SSH servers with their AI permissions (target_id = the İzleme item's id). */
    fun sshTargets(): List<PermissionSubject> = parseSshTargets(request("GET", "/api/ssh-targets"))

    /** One call of a save (see [permissionRequests]). */
    fun permissionCall(call: PermissionRequest) {
        request(call.method, call.path, call.body)
    }

    fun commandAllowlist(ref: PermissionRef): List<AllowEntry> =
        parseAllowlist(request("GET", "${permissionBase(ref)}/command-allowlist"))

    /** 400 pattern_not_allowed, 409 pattern_exists / allowlist_full. No password needed. */
    fun addCommandAllowlist(ref: PermissionRef, pattern: String) {
        request("POST", "${permissionBase(ref)}/command-allowlist", allowlistAddBody(pattern))
    }

    fun removeCommandAllowlist(ref: PermissionRef, entryId: String) {
        requireId(entryId)
        request("DELETE", "${permissionBase(ref)}/command-allowlist/${entryId.lowercase()}")
    }

    private fun permissionBase(ref: PermissionRef): String = ref.basePath ?: throw Error.Http(400, "invalid_request")

    // ---- Süreçler: one device's processes, and ending one (an admin's click is the approval) ----

    /** 409 device_offline, 404 device_not_found and 422 {error} (the device failed) come as [Error.Http]. */
    fun processes(deviceId: String): ProcessList {
        requireId(deviceId)
        return parseProcessList(request("GET", "/api/devices/${deviceId.lowercase()}/processes"))
    }

    /** Ends the exact row listed (the start time refuses a reused PID); 422 carries the device's reason. */
    fun killProcess(deviceId: String, process: ProcessInfo) {
        requireId(deviceId)
        request("POST", "/api/devices/${deviceId.lowercase()}/processes/kill", processKillBody(process), readTimeoutMs = 45_000)
    }

    // ---- Konteynerler: Docker containers of an agent device (gateway/src/device-containers.ts) or of a
    // shared SSH server (gateway/src/ssh-app-routes.ts): the same routes under [HostSubject.basePath].
    // 409 device_offline / connector_offline, 404, 403 forbidden, 400 and 422 {ok:false,error[,code]} come as [Error.Http].

    private fun host(ref: PermissionRef, suffix: String): String =
        hostPath(ref, suffix) ?: throw Error.Http(400, "invalid_request")

    fun containers(ref: PermissionRef): ContainerList =
        parseContainerList(request("GET", host(ref, "/containers"), readTimeoutMs = 45_000))

    fun containerLogs(ref: PermissionRef, container: ContainerInfo, tail: Int): ContainerLogs {
        val query = containerLogsQuery(container.daemon, container.id, tail)
        return parseContainerLogs(request("GET", host(ref, "/containers/logs?$query"), readTimeoutMs = 45_000))
    }

    /** The state after the action, when the agent reports it. */
    fun containerAction(ref: PermissionRef, container: ContainerInfo, action: ContainerAction): ContainerState? {
        val json = request("POST", host(ref, "/containers/action"), containerActionBody(container, action), readTimeoutMs = 90_000)
        return parseActionState(json)
    }

    // ---- Servisler: systemd services of an agent device (gateway/src/device-services.ts) or a shared SSH server ----
    // The same errors as Konteynerler; a device without systemd answers 422 with its reason.
    // An SSH server's journal is not readable yet (422): the screen hides Loglar for it.

    fun services(ref: PermissionRef): ServiceList =
        parseServiceList(request("GET", host(ref, "/services"), readTimeoutMs = 45_000))

    fun serviceLogs(ref: PermissionRef, unit: ServiceUnit, sinceMinutes: Int, level: ServiceLogLevel): ServiceLogs {
        val query = serviceLogsQuery(unit.unit, sinceMinutes, level)
        return parseServiceLogs(request("GET", host(ref, "/services/logs?$query"), readTimeoutMs = 45_000))
    }

    /** The states after the action, as the agent reports them. */
    fun serviceAction(ref: PermissionRef, unit: ServiceUnit, action: ServiceAction): ServiceActionResult {
        val json = request("POST", host(ref, "/services/action"), serviceActionBody(unit, action), readTimeoutMs = 90_000)
        return parseServiceActionResult(json)
    }

    // ---- Ağ ve güvenlik (read-only): listening ports + firewall, and the security summary, of an agent
    // device or a shared SSH server. A part the machine could not read comes back as {error} inside the reply.

    fun network(ref: PermissionRef): NetworkReport =
        parseNetwork(request("GET", host(ref, "/network"), readTimeoutMs = 60_000))

    /** Geçmiş (INF-15): the metric history over one of [METRIC_RANGES]. 400 invalid_range; 404 unknown/foreign id (or an older server). */
    fun metricHistory(ref: PermissionRef, range: String): MetricHistory =
        parseMetricHistory(request("GET", metricHistoryPath(ref, range) ?: throw Error.Http(400, "invalid_request"), readTimeoutMs = 45_000))

    /** İşlemler (V2 B03): the newest approved operations, of one device or SSH server when [deviceId] is given (viewer and up). */
    fun operations(deviceId: String? = null): OperationPage = parseOperationPage(request("GET", operationsPath(deviceId)))

    /** Öneriler (P6b): the newest AI remediation proposals and how many wait for a decision (viewer and up). */
    fun remediations(deviceId: String? = null): RemediationPage = parseRemediationPage(request("GET", remediationsPath(deviceId)))

    /** One proposal with its steps, checks, results and stepsHash. 404 remediation_not_found. */
    fun remediation(id: String): Remediation =
        parseRemediationDetail(request("GET", remediationPath(id) ?: throw Error.Http(400, "invalid_request")))
            ?: throw Error.Http(404, "remediation_not_found")

    /**
     * Onayla: sends back the stepsHash of [seen], the detail the person looked at (admin, a person
     * only). 409 steps_hash_mismatch when the steps changed, remediation_expired, remediation_not_pending.
     */
    fun approveRemediation(seen: Remediation): Remediation = remediationCall(
        remediationActionPath(seen.id, "approve"),
        remediationApproveBody(seen) ?: throw Error.Http(400, "invalid_request"),
    )

    /** Reddet, with an optional reason (operator, a person only). */
    fun rejectRemediation(id: String, reason: String?): Remediation =
        remediationCall(remediationActionPath(id, "reject"), remediationRejectBody(reason))

    /** İptal: no further step starts (operator). 409 remediation_not_cancellable. */
    fun cancelRemediation(id: String): Remediation = remediationCall(remediationActionPath(id, "cancel"), JSONObject())

    /** AI device-removal proposals: pending and recent, the count, and whether this person may approve (viewer and up). */
    fun deviceRemovals(): DeviceRemovalPage = parseDeviceRemovalPage(request("GET", DEVICE_REMOVALS_PATH))

    /** One device-removal proposal. 404 removal_not_found. */
    fun deviceRemoval(id: String): DeviceRemoval =
        request("GET", deviceRemovalPath(id) ?: throw Error.Http(400, "invalid_request"))
            .optJSONObject("item")?.let(::parseDeviceRemoval) ?: throw Error.Http(404, "removal_not_found")

    /** "Onayla ve kaldır" (admin, a person only). 409 device_online when the device connected again. */
    fun approveDeviceRemoval(id: String): DeviceRemoval = removalCall(deviceRemovalActionPath(id, "approve"), JSONObject())

    /** Reddet, with an optional reason (operator, a person only). */
    fun rejectDeviceRemoval(id: String, reason: String?): DeviceRemoval =
        removalCall(deviceRemovalActionPath(id, "reject"), deviceRemovalRejectBody(reason))

    private fun removalCall(path: String?, body: JSONObject): DeviceRemoval =
        request("POST", path ?: throw Error.Http(400, "invalid_request"), body)
            .optJSONObject("item")?.let(::parseDeviceRemoval) ?: throw Error.Http(502, "bad_response")

    private fun remediationCall(path: String?, body: JSONObject): Remediation =
        parseRemediationDetail(request("POST", path ?: throw Error.Http(400, "invalid_request"), body))
            ?: throw Error.Http(502, "bad_response")

    /**
     * "Günlüğü sıfırla" (P6b): moves the corrupt operation journal aside and starts a fresh one
     * (operator, a person only). 409 agent_update_required / device_offline / journal_not_corrupt;
     * 422 with the agent's error. Returns where the old file went.
     */
    fun resetOperationJournal(deviceId: String): String? =
        request("POST", journalResetPath(deviceId) ?: throw Error.Http(400, "invalid_request"), JSONObject()).optNullable("movedTo")

    /** One operation with the server's explanation and (operator and up) its result. 404 operation_not_found. */
    fun operation(id: String): Operation =
        parseOperationDetail(request("GET", operationPath(id) ?: throw Error.Http(400, "invalid_request")))
            ?: throw Error.Http(404, "operation_not_found")

    fun security(ref: PermissionRef): SecuritySummary =
        parseSecurity(request("GET", host(ref, "/security"), readTimeoutMs = 60_000)) ?: throw Error.Http(502, "bad_response")

    /** Yeniden başlat / Kapat (admin): the typed name and the tap are the approval. */
    fun power(ref: PermissionRef, action: PowerAction, confirmName: String, delaySeconds: Int): PowerOperation? =
        parsePowerReply(request("POST", host(ref, "/power"), powerBody(action, confirmName, delaySeconds), readTimeoutMs = 90_000))

    // ---- Dosyalar and Terminal of an agent device (gateway/src/device-workspace.ts) or of a shared SSH
    // server (gateway/src/ssh-app-routes.ts): the same routes and shapes under [hostPath].
    // 404 device_not_found / target_not_found, 409 device_offline / connector_offline, 403 forbidden /
    // readonly_preset, 413 file_too_large (1 MiB on an SSH server) and 422 {error} come as [Error.Http].

    private fun valid(path: String?): String = path ?: throw Error.Http(400, "invalid_request")

    fun fileRoots(ref: PermissionRef): FileRoots = parseFileRoots(request("GET", valid(filesPath(ref)), readTimeoutMs = 45_000))

    fun listFiles(ref: PermissionRef, path: String): List<FileItem> =
        parseFileListing(request("GET", valid(filesPath(ref, path)), readTimeoutMs = 45_000))

    fun readFile(ref: PermissionRef, path: String): FileContent =
        parseFileContent(request("GET", valid(fileContentPath(ref, path)), readTimeoutMs = 60_000))

    /** [expectedSha256]: the hash read when the file was opened; the agent refuses (422) if it changed since. */
    fun writeFile(ref: PermissionRef, path: String, bytes: ByteArray, expectedSha256: String?) {
        val body = fileWriteBody(path, Base64.getEncoder().encodeToString(bytes), expectedSha256)
        request("PUT", valid(fileContentPath(ref)), body, readTimeoutMs = 60_000)
    }

    fun makeFolder(ref: PermissionRef, path: String) {
        request("POST", host(ref, "/files/mkdir"), JSONObject().put("path", path), readTimeoutMs = 45_000)
    }

    fun moveFile(ref: PermissionRef, source: String, destination: String) {
        request("POST", host(ref, "/files/move"), JSONObject().put("source", source).put("destination", destination), readTimeoutMs = 45_000)
    }

    fun deleteFile(ref: PermissionRef, path: String, recursive: Boolean) {
        request("POST", host(ref, "/files/delete"), JSONObject().put("path", path).put("recursive", recursive), readTimeoutMs = 60_000)
    }

    /** Starts a shell on the device or SSH server; returns its session id. */
    fun terminalStart(ref: PermissionRef, cols: Int, rows: Int): String {
        val json = request("POST", valid(terminalPath(ref)), JSONObject().put("cols", cols).put("rows", rows), readTimeoutMs = 45_000)
        return json.optNullable("sessionId") ?: throw Error.Http(422, "no_session")
    }

    private fun session(ref: PermissionRef, sessionId: String, suffix: String = ""): String =
        valid(terminalPath(ref, sessionId, suffix))

    fun terminalRead(ref: PermissionRef, sessionId: String): TerminalChunk =
        parseTerminalChunk(request("GET", session(ref, sessionId)))

    fun terminalInput(ref: PermissionRef, sessionId: String, bytes: ByteArray) {
        request("POST", session(ref, sessionId, "/input"), JSONObject().put("dataBase64", Base64.getEncoder().encodeToString(bytes)))
    }

    fun terminalResize(ref: PermissionRef, sessionId: String, cols: Int, rows: Int) {
        request("POST", session(ref, sessionId, "/resize"), JSONObject().put("cols", cols).put("rows", rows))
    }

    fun terminalStop(ref: PermissionRef, sessionId: String) {
        request("DELETE", session(ref, sessionId))
    }

    // ---- Zamanlanmış görevler (gateway/src/scheduled-tasks-api.ts) ----

    fun scheduledTasks(): List<ScheduledTask> = parseScheduledTasks(request("GET", "/api/scheduled-tasks"))

    fun createScheduledTask(draft: TaskDraft) {
        request("POST", "/api/scheduled-tasks", draft.toJson())
    }

    fun updateScheduledTask(id: String, patch: JSONObject) {
        requireId(id)
        request("PATCH", "/api/scheduled-tasks/${id.lowercase()}", patch)
    }

    fun deleteScheduledTask(id: String) {
        requireId(id)
        request("DELETE", "/api/scheduled-tasks/${id.lowercase()}")
    }

    fun runScheduledTask(id: String) {
        requireId(id)
        request("POST", "/api/scheduled-tasks/${id.lowercase()}/run", JSONObject())
    }

    fun scheduledTaskRuns(id: String, limit: Int = 50): List<TaskRun> {
        requireId(id)
        return parseTaskRuns(request("GET", "/api/scheduled-tasks/${id.lowercase()}/runs?limit=${limit.coerceIn(1, 200)}"))
    }

    /** The next (up to 5) run times the server computes; 400 with its message when the schedule is invalid. */
    fun previewSchedule(schedule: TaskSchedule, timezone: String): List<Long> {
        val body = JSONObject().put("schedule", schedule.toJson())
        timezone.trim().takeIf { it.isNotEmpty() }?.let { body.put("timezone", it) }
        return parsePreview(request("POST", "/api/scheduled-tasks/preview", body))
    }

    // ---- Alarmlar: the server's alerts (gateway/src/alerts-api.ts; Alerts.kt) ----
    // Every member reads and acknowledges; rules and mutes need an admin (403 forbidden as [Error.Http]).

    /** state "open" (open and acknowledged) or "all"; [since]: the previous reply's observedAt. */
    fun alerts(state: String, since: String? = null): AlertPage = parseAlertPage(request("GET", alertListPath(state, since)))

    fun alert(id: String): AlertItem? {
        requireId(id)
        return AlertItem.from(request("GET", "/api/alerts/${id.lowercase()}"))
    }

    /** "Ayrıntılar": the read-only evidence bundle of one alert (the server takes up to ~15 s for live parts). */
    fun alertContext(id: String, minutes: Int? = null): IncidentContext {
        requireId(id)
        return parseIncidentContext(request("GET", incidentContextPath(id, minutes), readTimeoutMs = 45_000))
    }

    /** 409 already_resolved comes as [Error.Http]. */
    fun acknowledgeAlert(id: String): AlertItem? {
        requireId(id)
        return AlertItem.from(request("POST", "/api/alerts/${id.lowercase()}/acknowledge", JSONObject()))
    }

    fun alertSettings(): AlertSettings = parseAlertSettings(request("GET", "/api/alert-settings"))

    fun putAlertRule(body: JSONObject) {
        request("PUT", "/api/alert-settings/rules", body)
    }

    fun addAlertMute(body: JSONObject) {
        request("POST", "/api/alert-settings/mutes", body)
    }

    fun removeAlertMute(id: String) {
        requireId(id)
        request("DELETE", "/api/alert-settings/mutes/${id.lowercase()}")
    }

    fun putAlertPreferences(body: JSONObject): AlertPreferences {
        val json = request("PUT", "/api/alert-settings/preferences", body)
        return AlertPreferences(
            push = json.optBoolean("push", true), email = json.optBoolean("email", false),
            minSeverity = if (json.optString("minSeverity") == "critical") "critical" else "warning",
        )
    }

    // ---- Uç noktalar: endpoint checks (Endpoints.kt). Every member reads; owner/admin change and run them. ----

    fun endpointChecks(): List<EndpointCheck> = parseEndpointChecks(request("GET", "/api/endpoint-checks"))

    /** 400 invalid_check (with [Error.Http.field]) or target_not_public, 409 limit_reached come as [Error.Http]. */
    fun createEndpointCheck(draft: EndpointDraft): EndpointCheck? =
        request("POST", "/api/endpoint-checks", draft.toJson()).optJSONObject("check")?.let(EndpointCheck::from)

    /** PATCH with the fields to change (the whole draft, or [endpointEnabledBody]). */
    fun updateEndpointCheck(id: String, patch: JSONObject): EndpointCheck? {
        requireEndpointId(id)
        return request("PATCH", "/api/endpoint-checks/$id", patch).optJSONObject("check")?.let(EndpointCheck::from)
    }

    fun deleteEndpointCheck(id: String) {
        requireEndpointId(id)
        request("DELETE", "/api/endpoint-checks/$id")
    }

    /** Newest first, at most 500. */
    fun endpointResults(id: String, hours: Int = 24): List<EndpointResult> {
        requireEndpointId(id)
        return parseEndpointResults(request("GET", endpointResultsPath(id, hours)))
    }

    /** "Şimdi dene": runs the saved check now; the result is stored. */
    fun runEndpointCheck(id: String): EndpointResult? {
        requireEndpointId(id)
        return request("POST", "/api/endpoint-checks/$id/run", JSONObject(), readTimeoutMs = 45_000)
            .optJSONObject("result")?.let(EndpointResult::from)
    }

    /** The editor's "Dene": runs the unsaved check once; nothing is stored. */
    fun testEndpointCheck(draft: EndpointDraft): EndpointResult? =
        request("POST", "/api/endpoint-checks/test", draft.toJson(), readTimeoutMs = 45_000)
            .optJSONObject("result")?.let(EndpointResult::from)

    private fun requireEndpointId(id: String) {
        if (!ENDPOINT_ID.matches(id)) throw Error.Http(400, "invalid_request")
    }

    private fun items(json: JSONObject): List<JSONObject> {
        val array = json.optJSONArray("items") ?: return emptyList()
        return (0 until array.length()).mapNotNull { array.optJSONObject(it) }
    }

    private fun requireId(id: String) {
        if (!ID.matches(id)) throw Error.Http(400, "invalid_request")
    }

    companion object {
        val ID = Regex("^[0-9a-fA-F-]{36}$")
        const val DEFAULT_SERVER = "https://wecommander.app"
        const val LIVE_READ_TIMEOUT_MS = 40_000
    }
}

data class LinkStart(val requestId: String, val requestSecret: String, val approveUrl: String, val expiresInSeconds: Long)

data class Me(val name: String, val email: String?, val role: String, val organizationName: String?)

data class Approval(
    val id: String,
    val deviceId: String,
    val kind: String,
    val summary: String,
    val runAsRoot: Boolean,
    val targetLabel: String?,
    val status: String,
    val expiresAt: Long,
    val createdAt: Long,
) {
    companion object {
        fun from(json: JSONObject): Approval {
            val action = json.optJSONObject("action") ?: JSONObject()
            return Approval(
                id = json.getString("id"),
                deviceId = json.optString("device_id", json.optString("deviceId")),
                kind = json.optString("action_kind", json.optString("actionKind", action.optString("kind"))),
                summary = summary(action),
                runAsRoot = action.optString("runAs") == "root",
                targetLabel = json.optNullable("target_label") ?: json.optNullable("targetLabel"),
                status = json.optString("status", "pending"),
                expiresAt = parseTime(json.optString("expires_at", json.optString("expiresAt"))),
                createdAt = parseTime(json.optString("created_at", json.optString("createdAt"))),
            )
        }
    }
}

data class Device(
    val id: String,
    val name: String,
    val platform: String?,
    val online: Boolean,
    val trustLevel: String?,
    val trustFullUntil: String?,
    val revokedAt: String?,
    /** "root" when the AI's commands run as root there. */
    val runAs: String? = null,
    /** The machine's owner allowed root (only then can it be turned on). */
    val rootCapable: Boolean = false,
    /** Destructive commands are always refused (on unless turned off). */
    val safetyNet: Boolean = true,
    /** The safety net lets shutdown and reboot through. */
    val safetyNetAllowPower: Boolean = false,
    /** The agent itself runs as root. */
    val agentRoot: Boolean = false,
    val agentVersion: String? = null,
    /** null: the server does not know. */
    val updateAvailable: Boolean? = null,
    /** "installer", "app" or "needs_root". */
    val updateVia: String? = null,
    /** Set only while an update runs. */
    val updateRequestedAt: String? = null,
    /** The progress of the last remote update (null: none). */
    val update: UpdateProgress? = null,
    /** P6b: "ok" or "corrupt"; null: an older agent or not known. */
    val operationJournal: String? = null,
    /** When it was last connected (ISO time); null: never or an older gateway. */
    val lastSeenAt: String? = null,
    /** An old record of a machine that enrolled again: the newer record's id (docs/DEVICE_IDENTITY.md). */
    val supersededBy: String? = null,
    /** An update request waits for this device, offline for more than 10 minutes. */
    val updateOffline: Boolean = false,
    /** The app came from a store (App Store / Play): the store updates it, so "Güncel" reads "Store'da güncel". */
    val appStore: Boolean = false,
    /** "online", "booted" (on, no one signed in: DevicePresence.kt) or "offline"; derived for older gateways. */
    val state: String = deviceState(online, null),
    /** The Windows helper's report while "booted" (null otherwise). */
    val presence: DevicePresence? = null,
) {
    val isBooted: Boolean get() = state == DEVICE_BOOTED

    companion object {
        fun from(json: JSONObject) = Device(
            id = json.getString("id"),
            name = json.optString("name"),
            platform = json.optNullable("platform"),
            online = json.optBoolean("online"),
            trustLevel = json.optNullable("trust_level") ?: json.optNullable("trustLevel"),
            trustFullUntil = json.optNullable("trust_full_until") ?: json.optNullable("trustFullUntil"),
            revokedAt = json.optNullable("revoked_at") ?: json.optNullable("revokedAt"),
            runAs = json.optNullable("run_as") ?: json.optNullable("runAs"),
            rootCapable = json.optBoolean("root_capable", json.optBoolean("rootCapable", false)),
            safetyNet = json.optBoolean("safety_net", json.optBoolean("safetyNet", true)),
            safetyNetAllowPower = json.optBoolean("safety_net_allow_power", json.optBoolean("safetyNetAllowPower", false)),
            agentRoot = json.optBoolean("agent_root", json.optBoolean("agentRoot", false)),
            agentVersion = json.optNullable("agent_version") ?: json.optNullable("agentVersion"),
            updateAvailable = json.optBooleanOrNull("update_available") ?: json.optBooleanOrNull("updateAvailable"),
            updateVia = json.optNullable("update_via") ?: json.optNullable("updateVia"),
            updateRequestedAt = json.optNullable("update_requested_at") ?: json.optNullable("updateRequestedAt"),
            update = json.optJSONObject("update")?.let(UpdateProgress::from),
            operationJournal = json.optNullable("operationJournal"),
            lastSeenAt = json.optNullable("last_seen_at") ?: json.optNullable("lastSeenAt"),
            supersededBy = json.optNullable("supersededBy"),
            updateOffline = json.optBooleanOrNull("updateOffline") ?: false,
            appStore = json.optBooleanOrNull("app_store") ?: json.optBooleanOrNull("appStore") ?: false,
            state = deviceState(json.optBoolean("online"), json.optNullable("state")),
            presence = json.optJSONObject("presence")?.let(::parsePresence),
        )
    }
}

data class AutonomyItem(val id: String, val name: String, val trustFullUntil: String?)

fun JSONObject.optNullable(key: String): String? =
    if (isNull(key)) null else optString(key).ifEmpty { null }

fun parseTime(text: String): Long =
    runCatching { java.time.Instant.parse(text).toEpochMilli() }
        .recoverCatching { java.time.OffsetDateTime.parse(text).toInstant().toEpochMilli() }
        .getOrDefault(0L)

/** The exact thing an approval allows: the command, path or name (as the desktop apps show it). */
fun summary(action: JSONObject): String {
    action.optNullable("dataBase64")?.let { return terminalInput(it) }
    for (key in listOf("command", "path", "source", "name", "pid", "taskId", "sessionId")) {
        val value = action.opt(key)
        if (value is String && value.isNotEmpty()) return value
        if (value is Number) return "$key $value"
    }
    return ""
}

/** Terminal keystrokes as one line: Enter shows as ⏎, other control keys as ·. */
fun terminalInput(base64: String): String {
    val bytes = runCatching { Base64.getDecoder().decode(base64) }.getOrNull() ?: return ""
    return String(bytes, Charsets.UTF_8)
        .replace(Regex("\r\n|\r|\n"), "⏎")
        .replace(Regex("[\\u0000-\\u001f\\u007f]"), "·")
}
