package com.santasa.callsync

import android.Manifest
import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.telephony.PhoneStateListener
import android.telephony.TelephonyCallback
import android.telephony.TelephonyManager
import androidx.annotation.RequiresApi
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

class CallSyncService : Service() {

    private val executor = Executors.newSingleThreadScheduledExecutor()
    private var heartbeatFuture: ScheduledFuture<*>? = null

    private lateinit var telephonyManager: TelephonyManager
    private var modernCallback: TelephonyCallback? = null

    @Suppress("DEPRECATION")
    private var legacyListener: PhoneStateListener? = null

    @Volatile
    private var wasInCall = false

    override fun onCreate() {
        super.onCreate()
        SyncNotifications.ensureChannels(this)
        telephonyManager = getSystemService(TELEPHONY_SERVICE) as TelephonyManager
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!SyncConfig.isLoggedIn(this)) {
            SyncConfig.appendLog(this, "Service not started: user not signed in")
            stopSelf()
            return START_NOT_STICKY
        }
        val notification = buildNotification()
        ServiceCompat.startForeground(
            this,
            SyncNotifications.NOTIFICATION_ID_SERVICE,
            notification,
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        )
        SyncNotifications.cancelResumeNotification(this)
        registerCallStateListener()
        SyncConfig.setServiceRunning(this, true)
        if (SyncConfig.isAutoSyncEnabled(this)) {
            CallLogSweepWorker.schedulePeriodicSweep(this)
        }
        SyncConfig.appendLog(
            this,
            "Service started (${SyncConfig.getHospitalCode(this)} / ${SyncConfig.getDeskLabel(this)})"
        )
        if (heartbeatFuture == null || heartbeatFuture?.isCancelled == true) {
            heartbeatFuture = executor.scheduleAtFixedRate({
                DeviceMessageSyncManager.sendHeartbeat(this)
            }, 10L, 10L, TimeUnit.MINUTES)
        }
        executor.execute {
            DeviceMessageSyncManager.syncRecentSms(this)
            DeviceMessageSyncManager.sendHeartbeat(this)
        }
        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        if (SyncConfig.isAutoSyncEnabled(this)) {
            CallLogSweepWorker.schedulePeriodicSweep(this)
            SyncConfig.appendLog(this, "Task removed; WorkManager 15-min sweep armed")
        }
        super.onTaskRemoved(rootIntent)
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        SyncConfig.appendLog(this, "FGS time limit reached; handing off to WorkManager")
        if (SyncConfig.isAutoSyncEnabled(this)) {
            CallLogSweepWorker.schedulePeriodicSweep(this)
            CallLogSweepWorker.enqueueImmediateSweep(this)
            SyncNotifications.postTapToResumeNotification(this, "6h FGS limit reached")
        }
        stopSelf()
    }

    override fun onDestroy() {
        heartbeatFuture?.cancel(true)
        unregisterCallStateListener()
        SyncConfig.setServiceRunning(this, false)
        SyncConfig.appendLog(this, "Service stopped")
        executor.shutdownNow()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun buildNotification(): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val hosp = SyncConfig.getHospitalCode(this)
        val desk = SyncConfig.getDeskLabel(this)
        return NotificationCompat.Builder(this, SyncNotifications.CHANNEL_ID_SERVICE)
            .setContentTitle("TechpG Sync")
            .setContentText("$hosp • $desk")
            .setSmallIcon(R.drawable.ic_call_sync)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setSilent(true)
            .setOngoing(true)
            .setContentIntent(openIntent)
            .build()
    }

    private fun registerCallStateListener() {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.READ_PHONE_STATE)
            != PackageManager.PERMISSION_GRANTED
        ) {
            SyncConfig.appendLog(this, "Missing READ_PHONE_STATE; cannot listen")
            return
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (modernCallback == null) {
                val cb = ModernCallStateCallback()
                modernCallback = cb
                telephonyManager.registerTelephonyCallback(mainExecutor, cb)
            }
        } else {
            registerLegacyListener()
        }
    }

    @Suppress("DEPRECATION")
    private fun registerLegacyListener() {
        if (legacyListener == null) {
            val listener = object : PhoneStateListener() {
                @Deprecated("Deprecated in Java")
                override fun onCallStateChanged(state: Int, phoneNumber: String?) {
                    handleCallStateChanged(state)
                }
            }
            legacyListener = listener
            telephonyManager.listen(listener, PhoneStateListener.LISTEN_CALL_STATE)
        }
    }

    private fun unregisterCallStateListener() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            modernCallback?.let {
                telephonyManager.unregisterTelephonyCallback(it)
                modernCallback = null
            }
        } else {
            @Suppress("DEPRECATION")
            legacyListener?.let {
                telephonyManager.listen(it, PhoneStateListener.LISTEN_NONE)
                legacyListener = null
            }
        }
    }

    @RequiresApi(Build.VERSION_CODES.S)
    private inner class ModernCallStateCallback :
        TelephonyCallback(),
        TelephonyCallback.CallStateListener {
        override fun onCallStateChanged(state: Int) {
            handleCallStateChanged(state)
        }
    }

    private fun handleCallStateChanged(state: Int) {
        when (state) {
            TelephonyManager.CALL_STATE_RINGING,
            TelephonyManager.CALL_STATE_OFFHOOK -> {
                wasInCall = true
            }
            TelephonyManager.CALL_STATE_IDLE -> {
                if (wasInCall) {
                    wasInCall = false
                    executor.execute { syncAfterCallLogFlush() }
                }
            }
        }
    }

    private fun syncAfterCallLogFlush() {
        val pm = getSystemService(POWER_SERVICE) as? PowerManager
        val wakeLock = pm?.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            "TechpGCallSync:CallEndDelay"
        )?.apply {
            setReferenceCounted(false)
            acquire(5_000L)
        }
        try {
            Thread.sleep(2000L)
            CallSyncManager.syncPendingCalls(this)
            DeviceMessageSyncManager.syncRecentSms(this)
        } catch (_: InterruptedException) {
            // Service shutting down
        } finally {
            if (wakeLock?.isHeld == true) {
                wakeLock.release()
            }
        }
    }
}
