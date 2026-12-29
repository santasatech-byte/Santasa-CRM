package com.santasa.callsync

import android.app.Notification
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

class DeviceNotificationListener : NotificationListenerService() {

    private val executor = Executors.newSingleThreadScheduledExecutor()
    private var heartbeatFuture: ScheduledFuture<*>? = null

    override fun onListenerConnected() {
        super.onListenerConnected()
        val appContext = applicationContext
        if (SyncConfig.isLoggedIn(appContext) && SyncConfig.isAutoSyncEnabled(appContext)) {
            CallStateMonitor.start(appContext)
            CallLogSweepWorker.schedulePeriodicSweep(appContext)
            CallLogSweepWorker.enqueueImmediateSweep(appContext)
            if (heartbeatFuture == null || heartbeatFuture?.isCancelled == true) {
                heartbeatFuture = executor.scheduleAtFixedRate({
                    DeviceMessageSyncManager.sendHeartbeat(appContext)
                }, 10L, 10L, TimeUnit.MINUTES)
            }
            executor.execute {
                DeviceMessageSyncManager.syncRecentSms(appContext)
                DeviceMessageSyncManager.sendHeartbeat(appContext)
            }
        }
    }

    override fun onListenerDisconnected() {
        heartbeatFuture?.cancel(true)
        CallStateMonitor.stop()
        super.onListenerDisconnected()
    }

    override fun onDestroy() {
        heartbeatFuture?.cancel(true)
        CallStateMonitor.stop()
        executor.shutdownNow()
        super.onDestroy()
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        if (sbn == null) return
        if (!SyncConfig.isLoggedIn(applicationContext)) return

        val notification = sbn.notification ?: return
        if ((notification.flags and Notification.FLAG_GROUP_SUMMARY) != 0) return
        if ((notification.flags and Notification.FLAG_ONGOING_EVENT) != 0 || sbn.isOngoing) return

        val pkg = sbn.packageName ?: return
        val channel = when (pkg) {
            "com.whatsapp", "com.whatsapp.w4b" -> "whatsapp"
            "com.google.android.gm",
            "com.microsoft.office.outlook",
            "com.samsung.android.email.provider" -> "email"
            else -> return
        }

        val extras = notification.extras ?: return
        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim().orEmpty()
        val text = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.trim().orEmpty()
        val bigText = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()?.trim().orEmpty()
        val subText = extras.getCharSequence(Notification.EXTRA_SUB_TEXT)?.toString()?.trim().orEmpty()

        val preview = bigText.ifBlank { text }
        if (title.isBlank() && preview.isBlank()) return

        if (channel == "whatsapp" && isWhatsAppSystemNotification(title, preview)) {
            return
        }

        val postTime = sbn.postTime.takeIf { it > 0L } ?: System.currentTimeMillis()
        val senderName: String
        val senderContact: String
        val subject: String?

        if (channel == "whatsapp") {
            senderName = title.ifBlank { "WhatsApp" }
            senderContact = title
            subject = null
        } else {
            senderName = title.ifBlank { "Email" }
            senderContact = subText.ifBlank { title }
            subject = text.takeIf { it.isNotBlank() }
        }

        val externalKey = "${channel}_${pkg}_${postTime}_${(title + "|" + preview).hashCode()}"
        val appContext = applicationContext

        executor.execute {
            DeviceMessageSyncManager.syncMessage(
                context = appContext,
                channel = channel,
                direction = "incoming",
                senderName = senderName,
                senderContact = senderContact,
                subject = subject,
                messagePreview = preview,
                externalKey = externalKey,
                occurredAtMs = postTime
            )
        }
    }

    private fun isWhatsAppSystemNotification(title: String, body: String): Boolean {
        if (title.equals("You", ignoreCase = true)) return true
        val lowerTitle = title.lowercase()
        val lowerBody = body.lowercase()
        return lowerBody.contains("checking for new messages") ||
            lowerBody.contains("backup in progress") ||
            lowerBody.contains("finished backup") ||
            lowerBody.contains("whatsapp web is currently active") ||
            (lowerTitle == "whatsapp" && lowerBody.contains("new messages"))
    }
}
