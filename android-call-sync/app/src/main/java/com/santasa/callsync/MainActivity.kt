package com.santasa.callsync

import android.Manifest
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.text.Editable
import android.text.TextWatcher
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.RadioGroup
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    private val authExecutor = Executors.newSingleThreadExecutor()

    private lateinit var tvServiceStatus: TextView
    private lateinit var llLoginContainer: LinearLayout
    private lateinit var etEmail: EditText
    private lateinit var etPassword: EditText
    private lateinit var tvLoginError: TextView
    private lateinit var btnLogin: Button

    private lateinit var llDashboardContainer: LinearLayout
    private lateinit var tvAccountInfo: TextView
    private lateinit var tvLockedHospital: TextView
    private lateinit var llSuperAdminHospitalPicker: LinearLayout
    private lateinit var rgHospital: RadioGroup
    private lateinit var etDeskLabel: EditText
    private lateinit var tvPermissionStatus: TextView
    private lateinit var tvLogs: TextView

    private val permissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
            updatePermissionStatus()
            if (SyncConfig.isLoggedIn(this) &&
                !SyncConfig.isServiceRunning(this) &&
                hasPermission(Manifest.permission.READ_PHONE_STATE) &&
                hasPermission(Manifest.permission.READ_CALL_LOG)
            ) {
                startSyncService()
            }
        }

    private val uiReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                SyncConfig.ACTION_LOG_UPDATED -> refreshLogs()
                SyncConfig.ACTION_SERVICE_STATE_CHANGED -> refreshServiceStatus()
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        tvServiceStatus = findViewById(R.id.tvServiceStatus)
        llLoginContainer = findViewById(R.id.llLoginContainer)
        etEmail = findViewById(R.id.etEmail)
        etPassword = findViewById(R.id.etPassword)
        tvLoginError = findViewById(R.id.tvLoginError)
        btnLogin = findViewById(R.id.btnLogin)

        llDashboardContainer = findViewById(R.id.llDashboardContainer)
        tvAccountInfo = findViewById(R.id.tvAccountInfo)
        tvLockedHospital = findViewById(R.id.tvLockedHospital)
        llSuperAdminHospitalPicker = findViewById(R.id.llSuperAdminHospitalPicker)
        rgHospital = findViewById(R.id.rgHospital)
        etDeskLabel = findViewById(R.id.etDeskLabel)
        tvPermissionStatus = findViewById(R.id.tvPermissionStatus)
        tvLogs = findViewById(R.id.tvLogs)

        btnLogin.setOnClickListener { handleLogin() }
        setupDeskInput()

        findViewById<Button>(R.id.btnGrantPermissions).setOnClickListener {
            requestAllPermissions()
        }

        findViewById<Button>(R.id.btnBatteryUnrestricted).setOnClickListener {
            requestBatteryUnrestricted()
        }

        findViewById<Button>(R.id.btnNotificationAccess).setOnClickListener {
            startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
        }

        findViewById<Button>(R.id.btnCheckUpdate).setOnClickListener {
            AppUpdater.checkForUpdate(this, silentOnUpToDate = false)
        }

        findViewById<Button>(R.id.btnStartService).setOnClickListener {
            startSyncService()
        }

        findViewById<Button>(R.id.btnStopService).setOnClickListener {
            stopSyncService()
        }

        findViewById<Button>(R.id.btnLogout).setOnClickListener {
            handleLogout()
        }

        findViewById<Button>(R.id.btnClearLogs).setOnClickListener {
            SyncConfig.clearLogs(this)
        }

        renderAuthState()
        AppUpdater.checkForUpdate(this, silentOnUpToDate = true)
    }

    override fun onStart() {
        super.onStart()
        val filter = IntentFilter().apply {
            addAction(SyncConfig.ACTION_LOG_UPDATED)
            addAction(SyncConfig.ACTION_SERVICE_STATE_CHANGED)
        }
        ContextCompat.registerReceiver(this, uiReceiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
    }

    override fun onResume() {
        super.onResume()
        renderAuthState()
        if (SyncConfig.isLoggedIn(this) &&
            SyncConfig.isAutoSyncEnabled(this) &&
            !SyncConfig.isServiceRunning(this) &&
            hasPermission(Manifest.permission.READ_PHONE_STATE) &&
            hasPermission(Manifest.permission.READ_CALL_LOG)
        ) {
            startSyncService()
        }
    }

    override fun onStop() {
        super.onStop()
        unregisterReceiver(uiReceiver)
    }

    override fun onDestroy() {
        authExecutor.shutdownNow()
        super.onDestroy()
    }

    private fun renderAuthState() {
        val loggedIn = SyncConfig.isLoggedIn(this)
        if (!loggedIn) {
            llLoginContainer.visibility = View.VISIBLE
            llDashboardContainer.visibility = View.GONE
            tvServiceStatus.text = "Not signed in"
            return
        }

        llLoginContainer.visibility = View.GONE
        llDashboardContainer.visibility = View.VISIBLE

        val fullName = SyncConfig.getFullName(this)
        val email = SyncConfig.getUserEmail(this)
        val role = SyncConfig.getUserRole(this)
        val deviceId = SyncConfig.getDeviceId(this)
        val displayIdentity = if (fullName.isNotBlank()) "$fullName ($email)" else email
        tvAccountInfo.text = "$displayIdentity • $role\nDevice ID: $deviceId"

        val hospName = SyncConfig.getHospitalName(this)
        val hospCode = SyncConfig.getHospitalCode(this)
        if (SyncConfig.isSuperAdmin(this)) {
            tvLockedHospital.text = "Hospital: $hospName ($hospCode)"
            llSuperAdminHospitalPicker.visibility = View.VISIBLE
            setupHospitalSelector()
        } else {
            tvLockedHospital.text = "Hospital: $hospName ($hospCode) • Locked"
            llSuperAdminHospitalPicker.visibility = View.GONE
        }

        val currentDesk = SyncConfig.getDeskLabel(this)
        if (etDeskLabel.text?.toString() != currentDesk) {
            etDeskLabel.setText(currentDesk)
        }

        updatePermissionStatus()
        refreshServiceStatus()
        refreshLogs()
    }

    private fun handleLogin() {
        val email = etEmail.text?.toString()?.trim().orEmpty()
        val password = etPassword.text?.toString().orEmpty()
        if (email.isBlank() || password.isBlank()) {
            tvLoginError.text = "Please enter your email and password"
            tvLoginError.visibility = View.VISIBLE
            return
        }

        tvLoginError.visibility = View.GONE
        btnLogin.isEnabled = false
        btnLogin.text = "Signing in..."

        authExecutor.execute {
            val result = AuthClient.login(email, password)
            runOnUiThread {
                btnLogin.isEnabled = true
                btnLogin.text = "Sign In"
                when (result) {
                    is AuthClient.AuthResult.Success -> {
                        SyncConfig.saveLoginSession(
                            this,
                            result.email,
                            result.fullName,
                            result.hospitalCode,
                            result.hospitalName,
                            result.role
                        )
                        if (SyncConfig.getDeskLabel(this) == "Front Desk" && result.fullName.isNotBlank()) {
                            SyncConfig.setDeskLabel(this, result.fullName)
                        }
                        etPassword.setText("")
                        SyncConfig.appendLog(
                            this,
                            "Signed in: ${result.email} (${result.hospitalCode} • ${result.role})"
                        )
                        authExecutor.execute {
                            DeviceMessageSyncManager.sendHeartbeat(applicationContext, isLoggedIn = true)
                        }
                        renderAuthState()
                        if (hasPermission(Manifest.permission.READ_PHONE_STATE) &&
                            hasPermission(Manifest.permission.READ_CALL_LOG)
                        ) {
                            startSyncService()
                        } else {
                            requestAllPermissions()
                        }
                    }
                    is AuthClient.AuthResult.Error -> {
                        tvLoginError.text = result.message
                        tvLoginError.visibility = View.VISIBLE
                    }
                }
            }
        }
    }

    private fun handleLogout() {
        val hosp = SyncConfig.getHospitalCode(this)
        val desk = SyncConfig.getDeskLabel(this)
        val email = SyncConfig.getUserEmail(this)
        stopSyncService()
        SyncConfig.clearLoginSession(this)
        SyncConfig.appendLog(this, "Signed out")
        authExecutor.execute {
            DeviceMessageSyncManager.sendHeartbeat(
                applicationContext,
                isLoggedIn = false,
                overrideHospitalCode = hosp,
                overrideDeskLabel = desk,
                overrideEmail = email
            )
        }
        renderAuthState()
    }

    private fun setupHospitalSelector() {
        if (!SyncConfig.isSuperAdmin(this)) return
        val current = SyncConfig.getHospitalCode(this)
        val checkedId = when (current) {
            "SHH" -> R.id.rbShh
            "SMH" -> R.id.rbSmh
            "EDC" -> R.id.rbEdc
            else -> R.id.rbSsm
        }
        rgHospital.setOnCheckedChangeListener(null)
        rgHospital.check(checkedId)
        rgHospital.setOnCheckedChangeListener { _, id ->
            val code = when (id) {
                R.id.rbShh -> "SHH"
                R.id.rbSmh -> "SMH"
                R.id.rbEdc -> "EDC"
                else -> "SSM"
            }
            SyncConfig.setHospitalCode(this, code)
            tvLockedHospital.text = "Hospital: ${SyncConfig.getHospitalName(this)} ($code)"
            refreshServiceStatus()
        }
    }

    private fun setupDeskInput() {
        etDeskLabel.setText(SyncConfig.getDeskLabel(this))
        etDeskLabel.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
            override fun afterTextChanged(s: Editable?) {
                SyncConfig.setDeskLabel(this@MainActivity, s?.toString() ?: "")
            }
        })
    }

    private fun requiredPermissions(): List<String> {
        val perms = mutableListOf(
            Manifest.permission.READ_PHONE_STATE,
            Manifest.permission.READ_CALL_LOG,
            Manifest.permission.READ_PHONE_NUMBERS,
            Manifest.permission.READ_SMS
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            perms.add(Manifest.permission.READ_MEDIA_AUDIO)
        } else {
            perms.add(Manifest.permission.READ_EXTERNAL_STORAGE)
        }
        return perms
    }

    private fun hasPermission(permission: String): Boolean =
        ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    private fun isBatteryUnrestricted(): Boolean {
        val pm = getSystemService(POWER_SERVICE) as PowerManager
        return pm.isIgnoringBatteryOptimizations(packageName)
    }

    private fun isNotificationListenerEnabled(): Boolean {
        val flat = Settings.Secure.getString(contentResolver, "enabled_notification_listeners").orEmpty()
        val expected = ComponentName(this, DeviceNotificationListener::class.java).flattenToString()
        return flat.split(':').any { it.equals(expected, ignoreCase = true) || it.startsWith("$packageName/") }
    }

    private fun updatePermissionStatus() {
        val missing = requiredPermissions().filterNot { hasPermission(it) }
        val batteryOk = isBatteryUnrestricted()
        val notifOk = isNotificationListenerEnabled()
        val smsOk = hasPermission(Manifest.permission.READ_SMS)
        val permSummary = if (missing.isEmpty()) {
            "All runtime permissions granted"
        } else {
            "Missing: ${missing.joinToString { it.substringAfterLast('.') }}"
        }
        val batterySummary = if (batteryOk) "Battery: Unrestricted" else "Battery: Restricted (tap button)"
        val channelSummary = "Notification Access: ${if (notifOk) "ON" else "OFF"} • SMS Sync: ${if (smsOk) "ON" else "OFF"}"
        tvPermissionStatus.text = "$permSummary\n$batterySummary\n$channelSummary"
    }

    private fun requestAllPermissions() {
        val missing = requiredPermissions().filterNot { hasPermission(it) }
        if (missing.isEmpty()) {
            Toast.makeText(this, "All permissions already granted", Toast.LENGTH_SHORT).show()
            updatePermissionStatus()
            return
        }
        permissionLauncher.launch(missing.toTypedArray())
    }

    @SuppressLint("BatteryLife")
    private fun requestBatteryUnrestricted() {
        if (isBatteryUnrestricted()) {
            Toast.makeText(this, "Battery is already unrestricted", Toast.LENGTH_SHORT).show()
            return
        }
        try {
            val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = Uri.parse("package:$packageName")
            }
            startActivity(intent)
        } catch (_: Exception) {
            startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
        }
    }

    private fun startSyncService() {
        if (!SyncConfig.isLoggedIn(this)) {
            Toast.makeText(this, "Sign in first to start sync", Toast.LENGTH_SHORT).show()
            return
        }
        if (!hasPermission(Manifest.permission.READ_PHONE_STATE) ||
            !hasPermission(Manifest.permission.READ_CALL_LOG)
        ) {
            Toast.makeText(this, "Grant phone & call log permissions first", Toast.LENGTH_LONG).show()
            requestAllPermissions()
            return
        }

        val audioPerm = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            Manifest.permission.READ_MEDIA_AUDIO
        } else {
            Manifest.permission.READ_EXTERNAL_STORAGE
        }
        if (!hasPermission(audioPerm)) {
            SyncConfig.appendLog(this, "Warning: Audio permission missing; recordings will be skipped")
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            !hasPermission(Manifest.permission.POST_NOTIFICATIONS)
        ) {
            SyncConfig.appendLog(this, "Warning: Notification permission missing; status alerts hidden")
        }

        SyncConfig.setDeskLabel(this, etDeskLabel.text?.toString() ?: "")
        SyncConfig.setAutoSyncEnabled(this, true)
        // Stop foreground CallSyncService so zero notification is shown in the notification panel;
        // DeviceNotificationListener + CallStateMonitor + WorkManager handle 24/7 silent sync.
        stopService(Intent(this, CallSyncService::class.java))
        SyncNotifications.cancelResumeNotification(this)
        CallLogSweepWorker.schedulePeriodicSweep(this)
        CallLogSweepWorker.enqueueImmediateSweep(this)
        if (isNotificationListenerEnabled()) {
            try {
                android.service.notification.NotificationListenerService.requestRebind(
                    ComponentName(this, DeviceNotificationListener::class.java)
                )
            } catch (_: Exception) {}
        }
        refreshServiceStatus()
        SyncConfig.appendLog(this, "Silent background sync active (no notification)")
    }

    private fun stopSyncService() {
        SyncConfig.setAutoSyncEnabled(this, false)
        CallLogSweepWorker.cancelPeriodicSweep(this)
        SyncNotifications.cancelResumeNotification(this)
        stopService(Intent(this, CallSyncService::class.java))
    }

    private fun refreshServiceStatus() {
        if (!SyncConfig.isLoggedIn(this)) {
            tvServiceStatus.text = "Not signed in"
            return
        }
        val running = SyncConfig.isServiceRunning(this)
        val autoEnabled = SyncConfig.isAutoSyncEnabled(this)
        val hosp = SyncConfig.getHospitalCode(this)
        val desk = SyncConfig.getDeskLabel(this)
        tvServiceStatus.text = when {
            running || autoEnabled -> "Sync: Silent Active ($hosp • $desk)"
            else -> "Sync: Stopped"
        }
    }

    private fun refreshLogs() {
        val raw = SyncConfig.getLogsRaw(this)
        tvLogs.text = raw.ifBlank { "No sync events yet." }
    }
}
