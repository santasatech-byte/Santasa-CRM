package com.santasa.callsync

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

object SyncNotifications {
    const val CHANNEL_ID_SERVICE = "call_sync_channel"
    const val CHANNEL_ID_ALERTS = "call_sync_alerts"
    const val NOTIFICATION_ID_SERVICE = 1001
    const val NOTIFICATION_ID_RESUME = 1002

    fun ensureChannels(context: Context) {
        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        val serviceChannel = NotificationChannel(
            CHANNEL_ID_SERVICE,
            "TechpG Background Sync",
            NotificationManager.IMPORTANCE_MIN
        ).apply {
            description = "Silent background sync service"
            setShowBadge(false)
            setSound(null, null)
            enableVibration(false)
        }
        nm.createNotificationChannel(serviceChannel)
    }

    fun postTapToResumeNotification(context: Context, reason: String) {
        // Silent: do not show popup notifications to executives; WorkManager + NotificationListener handle background sync
    }

    fun cancelResumeNotification(context: Context) {
        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        nm.cancel(NOTIFICATION_ID_RESUME)
    }
}
