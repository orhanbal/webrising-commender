package app.wecommander.mobile

import android.Manifest
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Bolt
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.MonitorHeart
import androidx.compose.material.icons.outlined.NotificationsActive
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.VerifiedUser
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle

class MainActivity : FragmentActivity() {
    private val model: AppModel by viewModels()

    /** A screen a notification asked for (Notifications.OPEN_ALERTS), until Root has opened it. */
    val openRequest = mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        if (savedInstanceState == null) openRequest.value = intent?.getStringExtra(Notifications.EXTRA_OPEN)
        enableEdgeToEdge(
            statusBarStyle = androidx.activity.SystemBarStyle.dark(android.graphics.Color.TRANSPARENT),
            navigationBarStyle = androidx.activity.SystemBarStyle.dark(android.graphics.Color.TRANSPARENT),
        )
        super.onCreate(savedInstanceState)
        setContent {
            WecommanderTheme {
                Root(model, this)
            }
        }
    }

    override fun onNewIntent(intent: android.content.Intent) {
        super.onNewIntent(intent)
        intent.getStringExtra(Notifications.EXTRA_OPEN)?.let { openRequest.value = it }
    }

    fun openInBrowser(url: String) {
        runCatching { CustomTabsIntent.Builder().build().launchUrl(this, Uri.parse(url)) }
            .onFailure { startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, Uri.parse(url))) }
    }
}

enum class Tab { Approvals, Autonomy, Monitor, Alerts, Devices, Settings }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun Root(model: AppModel, activity: MainActivity) {
    val state by model.state.collectAsStateWithLifecycle()
    val monitor by model.monitor.collectAsStateWithLifecycle()
    val live by model.live.collectAsStateWithLifecycle()
    val processes by model.processes.collectAsStateWithLifecycle()
    val containers by model.containers.collectAsStateWithLifecycle()
    val containerLogs by model.containerLogs.collectAsStateWithLifecycle()
    val services by model.services.collectAsStateWithLifecycle()
    val serviceLogs by model.serviceLogs.collectAsStateWithLifecycle()
    val scheduled by model.scheduled.collectAsStateWithLifecycle()
    val files by model.workspace.files.collectAsStateWithLifecycle()
    val terminal by model.workspace.terminal.collectAsStateWithLifecycle()
    val permissions by model.permissions.state.collectAsStateWithLifecycle()
    val alerts by model.alerts.state.collectAsStateWithLifecycle()
    val endpoints by model.endpoints.state.collectAsStateWithLifecycle()
    val network by model.network.state.collectAsStateWithLifecycle()
    val history by model.history.state.collectAsStateWithLifecycle()
    val operations by model.operations.state.collectAsStateWithLifecycle()
    val remediations by model.remediations.state.collectAsStateWithLifecycle()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { model.runWhileOpen() }
    }
    // Alarmlar: every 30 s while the app is in front (the badge), at once after a push.
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { model.alerts.runWhileOpen() }
    }
    // İşlemler: the count on Onaylar every 30 s while the app is in front, the open list every 10 s.
    LaunchedEffect(lifecycle, state.phase) {
        if (state.phase == Phase.SignedIn) lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { model.operations.runWhileOpen() }
    }
    // Öneriler: the count on Onaylar every 30 s while the app is in front (at once after a push), the open list every 5 s.
    LaunchedEffect(lifecycle, state.phase) {
        if (state.phase == Phase.SignedIn) lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { model.remediations.runWhileOpen() }
    }
    val snackbar = remember { SnackbarHostState() }
    LaunchedEffect(state.error, state.message) {
        val text = state.error ?: state.message ?: return@LaunchedEffect
        snackbar.showSnackbar(text)
        model.clearMessages()
    }
    // Android 13+: ask once for notifications, right after sign-in.
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}
    LaunchedEffect(state.phase) {
        if (state.phase == Phase.SignedIn && Build.VERSION.SDK_INT >= 33 && !Notifications.allowed(activity)) {
            permission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }
    var tab by rememberSaveable { mutableStateOf(Tab.Approvals) }
    // Screens opened over a tab: one device's processes, or the scheduled tasks.
    var processesDevice by rememberSaveable { mutableStateOf<String?>(null) }
    // Opened from an İzleme card whose agent cannot end a process safely: Sonlandır is disabled.
    var processesKillBlocked by rememberSaveable { mutableStateOf(false) }
    var tasksOpen by rememberSaveable { mutableStateOf(false) }
    // "Uygulamaları indir", opened from Ayarlar.
    var downloadsOpen by rememberSaveable { mutableStateOf(false) }
    // Konteynerler of one agent device or shared SSH server (PermissionRef.encode(); its Loglar open over it from the model).
    var containersFor by rememberSaveable { mutableStateOf<String?>(null) }
    val containersRef = PermissionRef.decode(containersFor)
    // Servisler of one agent device or shared SSH server (PermissionRef.encode(); its Loglar open over it from the model).
    var servicesFor by rememberSaveable { mutableStateOf<String?>(null) }
    val servicesRef = PermissionRef.decode(servicesFor)
    // Ağ ve güvenlik (read-only) of one agent device or shared SSH server (PermissionRef.encode()).
    var networkFor by rememberSaveable { mutableStateOf<String?>(null) }
    val networkRef = PermissionRef.decode(networkFor)
    // Geçmiş (INF-15) of one agent device or shared SSH server (PermissionRef.encode()); from an alert's
    // details it opens over them, so back returns there.
    var historyFor by rememberSaveable { mutableStateOf<String?>(null) }
    val historyRef = PermissionRef.decode(historyFor)
    // Terminal and Dosyalar of one agent device or shared SSH server, inside the app (PermissionRef.encode()).
    var terminalFor by rememberSaveable { mutableStateOf<String?>(null) }
    val terminalRef = PermissionRef.decode(terminalFor)
    var filesFor by rememberSaveable { mutableStateOf<String?>(null) }
    val filesRef = PermissionRef.decode(filesFor)
    // Yapay zekâ yetkileri of a device or a shared SSH server (PermissionRef.encode()).
    var permissionsFor by rememberSaveable { mutableStateOf<String?>(null) }
    val permissionsRef = PermissionRef.decode(permissionsFor)
    val signedIn = state.phase == Phase.SignedIn
    val closeSubScreens: () -> Unit = {
        processesDevice = null
        containersFor = null
        model.closeContainerLogs()
        servicesFor = null
        model.closeServiceLogs()
        networkFor = null
        historyFor = null
        model.operations.close()
        model.remediations.close()
        terminalFor = null
        filesFor = null
        permissionsFor = null
        tasksOpen = false
        downloadsOpen = false
        model.alerts.closeDetails()
        model.endpoints.cancelEdit()
        model.endpoints.closeDetails()
    }
    LaunchedEffect(signedIn) {
        if (!signedIn) closeSubScreens()
    }
    // A tapped alert notification opens Alarmlar.
    val openRequest by activity.openRequest
    LaunchedEffect(openRequest, signedIn) {
        if (openRequest == Notifications.OPEN_ALERTS && signedIn) {
            closeSubScreens()
            tab = Tab.Alerts
            model.alerts.refresh()
        }
        // A tapped proposal notification opens its details in Öneriler (over Onaylar).
        val remediationId = openRequest?.takeIf { it.startsWith(Notifications.OPEN_REMEDIATION) }?.removePrefix(Notifications.OPEN_REMEDIATION)
        if (remediationId != null && signedIn) {
            closeSubScreens()
            tab = Tab.Approvals
            model.remediations.open(remediationId)
        }
        if (openRequest != null && signedIn) activity.openRequest.value = null
    }
    // Alarm "Ayrıntılar" opens over the Alarmlar list.
    val alertDetails = alerts.detailsFor?.takeIf { tab == Tab.Alerts }
    // Uç noktalar (a segment of Alarmlar): one check's details or the editor open over it.
    val endpointOverlay = tab == Tab.Alerts && alertDetails == null && endpoints.subScreen
    // İşlemler opens over Onaylar (or, from a device card, over İzleme); its details open over the list.
    val operationsOpen = signedIn && operations.open
    // Öneriler opens over Onaylar; a proposal's details open over the list.
    val remediationsOpen = signedIn && remediations.open
    val subScreen = signedIn &&
        (remediationsOpen || operationsOpen || processesDevice != null || containersRef != null || servicesRef != null || networkRef != null || historyRef != null || terminalRef != null || filesRef != null || permissionsRef != null || tasksOpen || downloadsOpen ||
            alertDetails != null || endpointOverlay)
    // Back inside Dosyalar first closes the editor and goes up a folder.
    val back: () -> Unit = {
        when {
            historyRef != null -> historyFor = null
            remediationsOpen -> if (remediations.detailsId != null) model.remediations.closeDetails() else model.remediations.close()
            operationsOpen -> if (operations.detailsId != null) model.operations.closeDetails() else model.operations.close()
            permissionsRef != null -> permissionsFor = null
            filesRef != null -> if (!model.workspace.filesBack()) filesFor = null
            terminalRef != null -> terminalFor = null
            processesDevice != null -> processesDevice = null
            containersRef != null -> if (containerLogs.container != null) model.closeContainerLogs() else containersFor = null
            servicesRef != null -> if (serviceLogs.unit != null) model.closeServiceLogs() else servicesFor = null
            networkRef != null -> networkFor = null
            tasksOpen -> tasksOpen = false
            downloadsOpen -> downloadsOpen = false
            endpointOverlay -> model.endpoints.back()
            else -> model.alerts.closeDetails()
        }
    }
    BackHandler(enabled = subScreen) { back() }
    val openDevice = filesRef?.id ?: terminalRef?.id ?: processesDevice ?: containersRef?.id ?: servicesRef?.id ?: networkRef?.id ?: historyRef?.id
    val deviceName = openDevice?.let { id ->
        monitor.items.firstOrNull { it.id == id }?.name ?: state.devices.firstOrNull { it.id == id }?.name ?: stringResource(R.string.unknown_device)
    }
    val windowsDevice = terminalRef?.takeIf { it.kind == PermissionKind.Device }?.id?.let { id ->
        (monitor.items.firstOrNull { it.id == id }?.platform ?: state.devices.firstOrNull { it.id == id }?.platform) == "windows"
    } ?: false
    val onTerminal: (PermissionRef) -> Unit = { closeSubScreens(); terminalFor = it.encode() }
    val onFiles: (PermissionRef) -> Unit = { closeSubScreens(); filesFor = it.encode() }
    val onContainers: (PermissionRef) -> Unit = { closeSubScreens(); containersFor = it.encode() }
    val logsContainer = containerLogs.container?.takeIf { containersRef != null && containerLogs.ref == containersRef }
    val onServices: (PermissionRef) -> Unit = { closeSubScreens(); servicesFor = it.encode() }
    val onNetwork: (PermissionRef) -> Unit = { closeSubScreens(); networkFor = it.encode() }
    val onHistory: (PermissionRef) -> Unit = { closeSubScreens(); historyFor = it.encode() }
    val onOperations: (PermissionRef?) -> Unit = { ref -> closeSubScreens(); model.operations.open(ref?.id) }
    val operationsDeviceName = operations.deviceId?.let { id ->
        monitor.items.firstOrNull { it.id == id }?.name ?: state.devices.firstOrNull { it.id == id }?.name
            ?: operations.items.firstOrNull { it.deviceId == id }?.deviceName ?: stringResource(R.string.unknown_device)
    }
    val remediationsDeviceName = remediations.deviceId?.let { id ->
        monitor.items.firstOrNull { it.id == id }?.name ?: state.devices.firstOrNull { it.id == id }?.name
            ?: remediations.items.firstOrNull { it.deviceId == id }?.deviceName ?: stringResource(R.string.unknown_device)
    }
    val logsService = serviceLogs.unit?.takeIf { servicesRef != null && serviceLogs.ref == servicesRef }
    // The device's platform (an SSH server is Linux): Servisler words start types and rights the Windows way
    // on Windows, and a service's logs are the Event Log on Windows and the unified log on a Mac.
    val servicesPlatform = servicesRef?.let { ref ->
        if (ref.kind == PermissionKind.Device) {
            monitor.items.firstOrNull { it.id == ref.id }?.platform ?: state.devices.firstOrNull { it.id == ref.id }?.platform
        } else "linux"
    }
    val servicesWindows = servicesRef?.kind == PermissionKind.Device && isWindowsPlatform(servicesPlatform)
    val onPermissions: (PermissionRef) -> Unit = { closeSubScreens(); permissionsFor = it.encode() }
    val permissionsName = permissionsRef?.let { ref ->
        permissions.subject?.takeIf { it.ref == ref }?.name
            ?: monitor.items.firstOrNull { it.id == ref.id }?.name
            ?: state.devices.firstOrNull { it.id == ref.id }?.name
            ?: stringResource(R.string.unknown_device)
    }

    Scaffold(
        topBar = {
            TopAppBar(
                navigationIcon = {
                    if (subScreen) {
                        IconButton(onClick = { back() }) {
                            Icon(Icons.AutoMirrored.Outlined.ArrowBack, stringResource(R.string.back))
                        }
                    }
                },
                actions = {
                    val device = processesDevice
                    when {
                        !signedIn -> {}
                        historyRef != null -> IconButton(onClick = { model.history.refresh() }, enabled = !history.loading) {
                            Icon(Icons.Outlined.Refresh, stringResource(R.string.refresh))
                        }
                        remediationsOpen -> IconButton(
                            onClick = { if (remediations.detailsId != null) model.remediations.loadDetails() else model.remediations.refresh() },
                        ) {
                            Icon(Icons.Outlined.Refresh, stringResource(R.string.refresh))
                        }
                        operationsOpen -> IconButton(
                            onClick = { if (operations.detailsId != null) model.operations.loadDetails() else model.operations.refresh() },
                        ) {
                            Icon(Icons.Outlined.Refresh, stringResource(R.string.refresh))
                        }
                        permissionsRef != null -> IconButton(onClick = { model.permissions.reload() }) {
                            Icon(Icons.Outlined.Refresh, stringResource(R.string.refresh))
                        }
                        filesRef != null -> IconButton(onClick = { model.workspace.refreshFiles() }) {
                            Icon(Icons.Outlined.Refresh, stringResource(R.string.refresh))
                        }
                        terminalRef != null -> {}
                        device != null -> IconButton(onClick = { model.refreshProcesses(device) }) {
                            Icon(Icons.Outlined.Refresh, stringResource(R.string.refresh))
                        }
                        containersRef != null -> IconButton(
                            onClick = {
                                if (logsContainer != null) model.loadContainerLogs()
                                else model.refreshContainers(containersRef)
                            },
                        ) {
                            Icon(Icons.Outlined.Refresh, stringResource(R.string.refresh))
                        }
                        servicesRef != null -> IconButton(
                            onClick = {
                                if (logsService != null) model.loadServiceLogs()
                                else model.refreshServices(servicesRef)
                            },
                        ) {
                            Icon(Icons.Outlined.Refresh, stringResource(R.string.refresh))
                        }
                        networkRef != null -> IconButton(onClick = { model.network.refresh() }, enabled = !network.loading) {
                            Icon(Icons.Outlined.Refresh, stringResource(R.string.refresh))
                        }
                        tasksOpen -> IconButton(onClick = { model.refreshScheduled() }) {
                            Icon(Icons.Outlined.Refresh, stringResource(R.string.refresh))
                        }
                        tab == Tab.Alerts && alertDetails != null -> IconButton(onClick = { model.alerts.loadDetails() }, enabled = !alerts.detailsLoading) {
                            Icon(Icons.Outlined.Refresh, stringResource(R.string.refresh))
                        }
                        endpointOverlay && endpoints.editing != null -> {}
                        endpointOverlay -> IconButton(onClick = { model.endpoints.refresh() }, enabled = !endpoints.refreshing) {
                            Icon(Icons.Outlined.Refresh, stringResource(R.string.refresh))
                        }
                        tab == Tab.Alerts -> IconButton(onClick = { model.alerts.refresh(); model.endpoints.refresh() }) {
                            Icon(Icons.Outlined.Refresh, stringResource(R.string.refresh))
                        }
                        tab == Tab.Monitor || tab == Tab.Devices -> IconButton(onClick = { tasksOpen = true }) {
                            Icon(Icons.Outlined.Schedule, stringResource(R.string.tasks_title))
                        }
                    }
                },
                title = {
                Text(
                    when {
                        state.phase != Phase.SignedIn -> stringResource(R.string.app_name)
                        historyRef != null -> stringResource(
                            R.string.history_title,
                            deviceName ?: alerts.detailsFor?.targetName?.ifEmpty { null } ?: stringResource(R.string.unknown_device),
                        )
                        remediationsOpen && remediations.detailsId != null -> stringResource(R.string.remediations_details_title)
                        remediationsOpen && remediationsDeviceName != null ->
                            stringResource(R.string.remediations_title_device, remediationsDeviceName)
                        remediationsOpen -> stringResource(R.string.remediations_title)
                        operationsOpen && operations.detailsId != null -> stringResource(R.string.operations_details_title)
                        operationsOpen && operationsDeviceName != null -> stringResource(R.string.operations_title_device, operationsDeviceName)
                        operationsOpen -> stringResource(R.string.operations_title)
                        permissionsName != null -> stringResource(R.string.permissions_title, permissionsName)
                        deviceName != null && filesRef != null -> stringResource(R.string.files_title, deviceName)
                        deviceName != null && terminalRef != null -> stringResource(R.string.terminal_title, deviceName)
                        logsContainer != null -> stringResource(R.string.container_logs_title, logsContainer.label)
                        deviceName != null && containersRef != null -> stringResource(R.string.containers_title, deviceName)
                        logsService != null -> stringResource(serviceLogsTitle(logsService.unit, servicesPlatform), logsService.unit)
                        deviceName != null && servicesRef != null -> stringResource(R.string.services_title, deviceName)
                        deviceName != null && networkRef != null -> stringResource(R.string.network_title, deviceName)
                        deviceName != null -> stringResource(R.string.processes_title, deviceName)
                        tasksOpen -> stringResource(R.string.tasks_title)
                        downloadsOpen -> stringResource(R.string.downloads_title)
                        alertDetails != null -> stringResource(
                            R.string.alert_details_title,
                            alertDetails.targetName.ifEmpty { stringResource(R.string.unknown_device) },
                        )
                        endpointOverlay && endpoints.editing != null -> stringResource(
                            if (endpoints.editingId == null) R.string.endpoints_add_title else R.string.endpoints_edit_title,
                        )
                        endpointOverlay -> endpoints.details?.name ?: stringResource(R.string.endpoints_title)
                        tab == Tab.Approvals -> stringResource(R.string.tab_approvals)
                        tab == Tab.Autonomy -> stringResource(R.string.tab_autonomy)
                        tab == Tab.Monitor -> stringResource(R.string.tab_monitor)
                        tab == Tab.Alerts -> stringResource(R.string.tab_alerts)
                        tab == Tab.Devices -> stringResource(R.string.tab_devices)
                        else -> stringResource(R.string.tab_settings)
                    },
                    maxLines = 1,
                    overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                )
            },
            )
        },
        snackbarHost = { SnackbarHost(snackbar) },
        bottomBar = {
            if (state.phase == Phase.SignedIn) {
                NavigationBar {
                    NavigationBarItem(
                        selected = tab == Tab.Approvals, onClick = { tab = Tab.Approvals; closeSubScreens() },
                        icon = {
                            BadgedBox(
                                badge = {
                                    when {
                                        // Requests and AI proposals that wait for the person.
                                        state.pending.isNotEmpty() || remediations.totalPending > 0 ->
                                            Badge { Text((state.pending.size + remediations.totalPending).toString()) }
                                        // Operations that may have run (UNKNOWN / INTERRUPTED): orange.
                                        operations.attention > 0 -> Badge(containerColor = OperationOrange, contentColor = Color.Black) {
                                            Text(operations.attention.toString())
                                        }
                                    }
                                },
                            ) {
                                Icon(Icons.Outlined.VerifiedUser, null)
                            }
                        },
                        label = { Text(stringResource(R.string.tab_approvals)) },
                    )
                    NavigationBarItem(
                        selected = tab == Tab.Autonomy, onClick = { tab = Tab.Autonomy; closeSubScreens() },
                        icon = {
                            BadgedBox(badge = { if (state.autonomy.isNotEmpty()) Badge() }) { Icon(Icons.Outlined.Bolt, null) }
                        },
                        label = { Text(stringResource(R.string.tab_autonomy)) },
                    )
                    NavigationBarItem(
                        selected = tab == Tab.Monitor, onClick = { tab = Tab.Monitor; closeSubScreens() },
                        icon = { Icon(Icons.Outlined.MonitorHeart, null) },
                        label = { Text(stringResource(R.string.tab_monitor)) },
                    )
                    NavigationBarItem(
                        selected = tab == Tab.Alerts, onClick = { tab = Tab.Alerts; closeSubScreens() },
                        icon = {
                            BadgedBox(badge = { if (alerts.openCount > 0) Badge { Text(alerts.openCount.toString()) } }) {
                                Icon(Icons.Outlined.NotificationsActive, null)
                            }
                        },
                        label = { Text(stringResource(R.string.tab_alerts), maxLines = 1, softWrap = false) },
                    )
                    NavigationBarItem(
                        selected = tab == Tab.Devices, onClick = { tab = Tab.Devices; closeSubScreens() },
                        icon = { Icon(Icons.Outlined.Devices, null) },
                        label = { Text(stringResource(R.string.tab_devices)) },
                    )
                    NavigationBarItem(
                        selected = tab == Tab.Settings, onClick = { tab = Tab.Settings; closeSubScreens() },
                        icon = { Icon(Icons.Outlined.Settings, null) },
                        label = { Text(stringResource(R.string.tab_settings)) },
                    )
                }
            }
        },
    ) { padding ->
        val modifier = Modifier.padding(padding)
        when (state.phase) {
            Phase.SignedOut -> SignInScreen(state, modifier, onSignIn = model::signIn)
            Phase.Linking -> LinkingScreen(
                state, modifier,
                onOpen = { state.approveUrl?.let(activity::openInBrowser) },
                onCancel = model::cancelSignIn,
            )
            Phase.SignedIn -> if (historyRef != null) {
                HistoryScreen(historyRef, history, modifier, model.history)
            } else if (remediationsOpen) {
                RemediationsScreen(
                    remediations, modifier, model.remediations,
                    // After the dialog that listed the steps: the fingerprint check, then exactly those steps.
                    onApprove = { seen ->
                        Biometric.confirm(activity, activity.getString(R.string.remediations_confirm_approve_title), seen.title) { ok ->
                            if (ok) model.remediations.approve(seen)
                        }
                    },
                    // "Onayla ve kaldır" after its dialog: the fingerprint check, then the removal.
                    onApproveRemoval = { removal ->
                        Biometric.confirm(activity, activity.getString(R.string.removals_approve), removal.title ?: "") { ok ->
                            if (ok) model.remediations.approveRemoval(removal.id)
                        }
                    },
                    onAlert = { alertId ->
                        closeSubScreens()
                        tab = Tab.Alerts
                        model.alerts.openDetailsById(alertId) { model.showError(it) }
                    },
                )
            } else if (operationsOpen) {
                OperationsScreen(operations, modifier, model.operations)
            } else if (permissionsRef != null) {
                AiPermissionsScreen(permissionsRef, permissions, modifier, model.permissions)
            } else if (filesRef != null) {
                FilesScreen(filesRef, state, files, modifier.consumeWindowInsets(padding), model.workspace)
            } else if (terminalRef != null) {
                TerminalScreen(terminalRef, windowsDevice, terminal, modifier.consumeWindowInsets(padding), model.workspace)
            } else if (processesDevice != null) {
                ProcessesScreen(processesDevice!!, state, processes, modifier, model, killBlocked = processesKillBlocked)
            } else if (containersRef != null) {
                if (logsContainer != null) {
                    ContainerLogsScreen(containerLogs, modifier.consumeWindowInsets(padding), model)
                } else {
                    ContainersScreen(containersRef, state, containers, modifier, model)
                }
            } else if (servicesRef != null) {
                if (logsService != null) {
                    ServiceLogsScreen(serviceLogs, modifier.consumeWindowInsets(padding), model, platform = servicesPlatform)
                } else {
                    ServicesScreen(servicesRef, state, services, modifier, model, windowsDevice = servicesWindows)
                }
            } else if (networkRef != null) {
                NetworkScreen(networkRef, network, modifier, model.network)
            } else if (tasksOpen) {
                ScheduledTasksScreen(state, scheduled, modifier, model)
            } else if (downloadsOpen) {
                AppDownloadsScreen(state.server, modifier)
            } else when (tab) {
                Tab.Approvals -> ApprovalsScreen(
                    state, modifier,
                    operationsAttention = operations.attention,
                    onOperations = { onOperations(null) },
                    remediationsPending = remediations.totalPending,
                    onRemediations = { closeSubScreens(); model.remediations.open() },
                ) { approval, approve ->
                    if (!approve) {
                        model.decide(approval, false)
                    } else {
                        Biometric.confirm(
                            activity,
                            activity.getString(R.string.confirm_approve_title),
                            approval.summary.ifEmpty { kindLabel(activity, approval.kind) },
                        ) { ok -> if (ok) model.decide(approval, true) }
                    }
                }
                Tab.Autonomy -> AutonomyScreen(state, modifier, model::startAutonomy, model::stopAutonomy)
                Tab.Monitor -> MonitorScreen(
                    state, monitor, live, modifier, model,
                    onProcesses = { id ->
                        processesKillBlocked = processKillBlocked(true, monitor.items.firstOrNull { it.id == id }?.canEndProcesses)
                        processesDevice = id
                    },
                    onTerminal = onTerminal, onFiles = onFiles, onPermissions = onPermissions,
                    onContainers = onContainers, onServices = onServices, onNetwork = onNetwork, onHistory = onHistory,
                    onOperations = { onOperations(it) },
                    onRemediations = { id -> closeSubScreens(); model.remediations.open(deviceId = id) },
                )
                Tab.Alerts -> AlertsScreen(
                    alerts, modifier, model.alerts, state, endpoints, model.endpoints,
                    // Over the alert's details: back returns to them.
                    onHistory = { historyFor = it.encode() },
                    onOpen = { item ->
                        val ref = item.ref
                        when {
                            alertDestination(item) == AlertDestination.Endpoint && item.endpointId.isNotEmpty() ->
                                model.endpoints.openDetails(item.endpointId)
                            ref == null -> tab = Tab.Monitor
                            alertDestination(item.rule) == AlertDestination.Services -> onServices(ref)
                            alertDestination(item.rule) == AlertDestination.Containers -> onContainers(ref)
                            else -> tab = Tab.Monitor
                        }
                    },
                )
                Tab.Devices -> DevicesScreen(
                    state, modifier, model, onRefresh = { model.refresh() },
                    onProcesses = { processesKillBlocked = false; processesDevice = it }, onTasks = { tasksOpen = true },
                    onTerminal = { onTerminal(HostSubject.device(it).ref) },
                    onFiles = { onFiles(HostSubject.device(it).ref) },
                    onPermissions = onPermissions,
                    onContainers = { onContainers(HostSubject.device(it).ref) },
                    onServices = { onServices(HostSubject.device(it).ref) },
                )
                Tab.Settings -> SettingsScreen(
                    state, modifier, model,
                    biometricsAvailable = Biometric.available(activity),
                    onOpenDashboard = { activity.openInBrowser(state.server) },
                    onDownloads = { closeSubScreens(); downloadsOpen = true },
                )
            }
        }
    }
    if (state.phase == Phase.SignedIn && state.needsRoot.isNotEmpty()) {
        NeedsRootDialog(state.needsRoot, onDismiss = model::dismissNeedsRoot)
    }
    // The browser opens by itself once a sign-in starts.
    LaunchedEffect(state.approveUrl) { state.approveUrl?.let(activity::openInBrowser) }
}
