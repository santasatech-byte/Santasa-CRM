package com.santasa.callsync

import android.Manifest
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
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
import android.widget.Button
import android.widget.EditText
import android.widget.RadioGroup
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat

class MainActivity : AppCompatActivity() {

    private lateinit var tvServiceStatus: TextView
    private lateinit var rgHospital: RadioGroup
    private lateinit var etDeskLabel: EditText
    private lateinit var tvPermissionStatus: TextView
    private lateinit var tvLogs: TextView

    private val permissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
            updatePermissionStatus()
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
        rgHospital = findViewById(R.id.rgHospital)
        etDeskLabel = findViewById(R.id.etDeskLabel)
        tvPermissionStatus = findViewById(R.id.tvPermissionStatus)
        tvLogs = findViewById(R.id.tvLogs)

        setupHospitalSelector()
        setupDeskInput()

        findViewById<Button>(R.id.btnGrantPermissions).setOnClickListener {
            requestAllPermissions()
        }

        findViewById<Button>(R.id.btnBatteryUnrestricted).setOnClickListener {
            requestBatteryUnrestricted()
        }

        findViewById<Button>(R.id.btnStartService).setOnClickListener {
            startSyncService()
        }

        findViewById<Button>(R.id.btnStopService).setOnClickListener {
            stopSyncService()
        }

        findViewById<Button>(R.id.btnClearLogs).setOnClickListener {
            SyncConfig.clearLogs(this)
        }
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
        updatePermissionStatus()
        if (SyncConfig.isAutoSyncEnabled(this) &&
            !SyncConfig.isServiceRunning(this) &&
            hasPermission(Manifest.permission.READ_PHONE_STATE) &&
            hasPermission(Manifest.permission.READ_CALL_LOG)
        ) {
            startSyncService()
        }
        refreshServiceStatus()
        refreshLogs()
    }

    override fun onStop() {
        super.onStop()
        unregisterReceiver(uiReceiver)
    }

    private fun setupHospitalSelector() {
        val current = SyncConfig.getHospitalCode(this)
        val checkedId = when (current) {
            "SHH" -> R.id.rbShh
            "SMH" -> R.id.rbSmh
            "EDC" -> R.id.rbEdc
            else -> R.id.rbSsm
        }
        rgHospital.check(checkedId)
        rgHospital.setOnCheckedChangeListener { _, id ->
            val code = when (id) {
                R.id.rbShh -> "SHH"
                R.id.rbSmh -> "SMH"
                R.id.rbEdc -> "EDC"
                else -> "SSM"
            }
            SyncConfig.setHospitalCode(this, code)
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
            Manifest.permission.READ_PHONE_NUMBERS
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            perms.add(Manifest.permission.READ_MEDIA_AUDIO)
            perms.add(Manifest.permission.POST_NOTIFICATIONS)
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

    private fun updatePermissionStatus() {
        val missing = requiredPermissions().filterNot { hasPermission(it) }
        val batteryOk = isBatteryUnrestricted()
        val permSummary = if (missing.isEmpty()) {
            "All runtime permissions granted"
        } else {
            "Missing: ${missing.joinToString { it.substringAfterLast('.') }}"
        }
        val batterySummary = if (batteryOk) "Battery: Unrestricted" else "Battery: Restricted (tap button)"
        tvPermissionStatus.text = "$permSummary\n$batterySummary"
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
        CallLogSweepWorker.schedulePeriodicSweep(this)
        val intent = Intent(this, CallSyncService::class.java)
        ContextCompat.startForegroundService(this, intent)
    }

    private fun stopSyncService() {
        SyncConfig.setAutoSyncEnabled(this, false)
        CallLogSweepWorker.cancelPeriodicSweep(this)
        SyncNotifications.cancelResumeNotification(this)
        stopService(Intent(this, CallSyncService::class.java))
    }

    private fun refreshServiceStatus() {
        val running = SyncConfig.isServiceRunning(this)
        val autoEnabled = SyncConfig.isAutoSyncEnabled(this)
        val hosp = SyncConfig.getHospitalCode(this)
        val desk = SyncConfig.getDeskLabel(this)
        tvServiceStatus.text = when {
            running -> "Service: Running ($hosp • $desk)"
            autoEnabled -> "Service: Sweep Active ($hosp • $desk)"
            else -> "Service: Stopped"
        }
    }

    private fun refreshLogs() {
        val raw = SyncConfig.getLogsRaw(this)
        tvLogs.text = raw.ifBlank { "No sync events yet." }
    }
}
