package com.santasa.callsync

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.PowerManager
import android.telephony.PhoneStateListener
import android.telephony.TelephonyCallback
import android.telephony.TelephonyManager
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat
import java.util.concurrent.Executors

/**
 * Shared call-state monitor used by DeviceNotificationListener so call-end sync
 * runs instantaneously in the background without requiring a foreground notification.
 */
object CallStateMonitor {

    private val executor = Executors.newSingleThreadExecutor()
    private var telephonyManager: TelephonyManager? = null
    private var modernCallback: Any? = null
    @Suppress("DEPRECATION")
    private var legacyListener: PhoneStateListener? = null
    @Volatile
    private var wasInCall = false

    @Synchronized
    fun start(context: Context) {
        val appContext = context.applicationContext
        if (ContextCompat.checkSelfPermission(appContext, Manifest.permission.READ_PHONE_STATE)
            != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        val tm = appContext.getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager ?: return
        telephonyManager = tm

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (modernCallback == null) {
                val cb = ModernCallStateCallback(appContext)
                modernCallback = cb
                tm.registerTelephonyCallback(appContext.mainExecutor, cb)
            }
        } else {
            registerLegacy(appContext, tm)
        }
    }

    @Synchronized
    fun stop() {
        val tm = telephonyManager ?: return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            (modernCallback as? TelephonyCallback)?.let {
                try { tm.unregisterTelephonyCallback(it) } catch (_: Exception) {}
                modernCallback = null
            }
        } else {
            @Suppress("DEPRECATION")
            legacyListener?.let {
                try { tm.listen(it, PhoneStateListener.LISTEN_NONE) } catch (_: Exception) {}
                legacyListener = null
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun registerLegacy(appContext: Context, tm: TelephonyManager) {
        if (legacyListener == null) {
            val listener = object : PhoneStateListener() {
                @Deprecated("Deprecated in Java")
                override fun onCallStateChanged(state: Int, phoneNumber: String?) {
                    handleState(appContext, state)
                }
            }
            legacyListener = listener
            tm.listen(listener, PhoneStateListener.LISTEN_CALL_STATE)
        }
    }

    @RequiresApi(Build.VERSION_CODES.S)
    private class ModernCallStateCallback(private val appContext: Context) :
        TelephonyCallback(),
        TelephonyCallback.CallStateListener {
        override fun onCallStateChanged(state: Int) {
            handleState(appContext, state)
        }
    }

    private fun handleState(appContext: Context, state: Int) {
        when (state) {
            TelephonyManager.CALL_STATE_RINGING,
            TelephonyManager.CALL_STATE_OFFHOOK -> {
                wasInCall = true
            }
            TelephonyManager.CALL_STATE_IDLE -> {
                if (wasInCall) {
                    wasInCall = false
                    executor.execute {
                        if (!SyncConfig.isLoggedIn(appContext) || !SyncConfig.isAutoSyncEnabled(appContext)) return@execute
                        val pm = appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
                        val wakeLock = pm?.newWakeLock(
                            PowerManager.PARTIAL_WAKE_LOCK,
                            "TechpGCallSync:SilentCallEnd"
                        )?.apply {
                            setReferenceCounted(false)
                            acquire(5_000L)
                        }
                        try {
                            Thread.sleep(2000L)
                            CallSyncManager.syncPendingCalls(appContext)
                            DeviceMessageSyncManager.syncRecentSms(appContext)
                        } catch (_: InterruptedException) {
                        } finally {
                            if (wakeLock?.isHeld == true) wakeLock.release()
                        }
                    }
                }
            }
        }
    }
}
