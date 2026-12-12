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
            "Santasa Call Sync",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Monitors call completion and syncs to Santasa CRM"
        }
        val alertChannel = NotificationChannel(
            CHANNEL_ID_ALERTS,
            "Call Sync Resume Alerts",
            NotificationManager.IMPORTANCE_DEFAULT
        ).apply {
            description = "Prompts to tap and resume instant call sync after reboot or Android time limit"
        }
        nm.createNotificationChannel(serviceChannel)
        nm.createNotificationChannel(alertChannel)
    }

    fun postTapToResumeNotification(context: Context, reason: String) {
        ensureChannels(context)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }

        val launchIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingIntent = PendingIntent.getActivity(
            context,
            NOTIFICATION_ID_RESUME,
            launchIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        val notification = NotificationCompat.Builder(context, CHANNEL_ID_ALERTS)
            .setSmallIcon(R.drawable.ic_call_sync)
            .setContentTitle("Tap to resume instant Call Sync")
            .setContentText("$reason • 15-min background sweep is active")
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .build()

        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        try {
            nm.notify(NOTIFICATION_ID_RESUME, notification)
        } catch (_: SecurityException) {
            // Permission revoked concurrently
        }
    }

    fun cancelResumeNotification(context: Context) {
        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        nm.cancel(NOTIFICATION_ID_RESUME)
    }
}
