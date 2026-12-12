package com.santasa.callsync

import android.app.ForegroundServiceStartNotAllowedException
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.content.ContextCompat

class BootReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        if (action != Intent.ACTION_BOOT_COMPLETED &&
            action != Intent.ACTION_MY_PACKAGE_REPLACED &&
            action != ACTION_QUICKBOOT_POWERON
        ) {
            return
        }

        if (!SyncConfig.isLoggedIn(context) || !SyncConfig.isAutoSyncEnabled(context)) {
            return
        }

        CallLogSweepWorker.schedulePeriodicSweep(context)
        CallLogSweepWorker.enqueueImmediateSweep(context)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            SyncConfig.appendLog(
                context,
                "Boot/update: 15-min sweep armed; tap notification to resume live listener"
            )
            SyncNotifications.postTapToResumeNotification(context, "Device restarted")
            return
        }

        try {
            ContextCompat.startForegroundService(
                context,
                Intent(context, CallSyncService::class.java)
            )
            SyncConfig.appendLog(context, "Boot/update: restarted CallSyncService + sweep")
        } catch (e: Exception) {
            val reason = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                e is ForegroundServiceStartNotAllowedException
            ) {
                "Background FGS restricted"
            } else {
                "Service restart deferred"
            }
            SyncConfig.appendLog(context, "Boot/update FGS fallback ($reason); sweep armed")
            SyncNotifications.postTapToResumeNotification(context, reason)
        }
    }

    companion object {
        private const val ACTION_QUICKBOOT_POWERON = "android.intent.action.QUICKBOOT_POWERON"
    }
}
