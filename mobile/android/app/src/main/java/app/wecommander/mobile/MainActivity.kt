package app.wecommander.mobile

import android.Manifest
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Bolt
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.MonitorHeart
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.VerifiedUser
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle

class MainActivity : FragmentActivity() {
    private val model: AppModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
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

    fun openInBrowser(url: String) {
        runCatching { CustomTabsIntent.Builder().build().launchUrl(this, Uri.parse(url)) }
            .onFailure { startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, Uri.parse(url))) }
    }
}

enum class Tab { Approvals, Autonomy, Monitor, Devices, Settings }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun Root(model: AppModel, activity: MainActivity) {
    val state by model.state.collectAsStateWithLifecycle()
    val monitor by model.monitor.collectAsStateWithLifecycle()
    val live by model.live.collectAsStateWithLifecycle()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) { model.runWhileOpen() }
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

    Scaffold(
        topBar = {
            TopAppBar(title = {
                Text(
                    when {
                        state.phase != Phase.SignedIn -> stringResource(R.string.app_name)
                        tab == Tab.Approvals -> stringResource(R.string.tab_approvals)
                        tab == Tab.Autonomy -> stringResource(R.string.tab_autonomy)
                        tab == Tab.Monitor -> stringResource(R.string.tab_monitor)
                        tab == Tab.Devices -> stringResource(R.string.tab_devices)
                        else -> stringResource(R.string.tab_settings)
                    },
                )
            })
        },
        snackbarHost = { SnackbarHost(snackbar) },
        bottomBar = {
            if (state.phase == Phase.SignedIn) {
                NavigationBar {
                    NavigationBarItem(
                        selected = tab == Tab.Approvals, onClick = { tab = Tab.Approvals },
                        icon = {
                            BadgedBox(badge = { if (state.pending.isNotEmpty()) Badge { Text(state.pending.size.toString()) } }) {
                                Icon(Icons.Outlined.VerifiedUser, null)
                            }
                        },
                        label = { Text(stringResource(R.string.tab_approvals)) },
                    )
                    NavigationBarItem(
                        selected = tab == Tab.Autonomy, onClick = { tab = Tab.Autonomy },
                        icon = {
                            BadgedBox(badge = { if (state.autonomy.isNotEmpty()) Badge() }) { Icon(Icons.Outlined.Bolt, null) }
                        },
                        label = { Text(stringResource(R.string.tab_autonomy)) },
                    )
                    NavigationBarItem(
                        selected = tab == Tab.Monitor, onClick = { tab = Tab.Monitor },
                        icon = { Icon(Icons.Outlined.MonitorHeart, null) },
                        label = { Text(stringResource(R.string.tab_monitor)) },
                    )
                    NavigationBarItem(
                        selected = tab == Tab.Devices, onClick = { tab = Tab.Devices },
                        icon = { Icon(Icons.Outlined.Devices, null) },
                        label = { Text(stringResource(R.string.tab_devices)) },
                    )
                    NavigationBarItem(
                        selected = tab == Tab.Settings, onClick = { tab = Tab.Settings },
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
            Phase.SignedIn -> when (tab) {
                Tab.Approvals -> ApprovalsScreen(state, modifier) { approval, approve ->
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
                Tab.Monitor -> MonitorScreen(state, monitor, live, modifier, model)
                Tab.Devices -> DevicesScreen(state, modifier, model, onRefresh = { model.refresh() })
                Tab.Settings -> SettingsScreen(
                    state, modifier, model,
                    biometricsAvailable = Biometric.available(activity),
                    onOpenDashboard = { activity.openInBrowser(state.server) },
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
