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
        SyncConfig.appendLog(context, "Boot/update: silent background sync armed")
    }

    companion object {
        private const val ACTION_QUICKBOOT_POWERON = "android.intent.action.QUICKBOOT_POWERON"
    }
}
