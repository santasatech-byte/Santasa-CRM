package com.santasa.callsync

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

class CallLogSweepWorker(
    appContext: Context,
    params: WorkerParameters
) : Worker(appContext, params) {

    override fun doWork(): Result {
        if (!SyncConfig.isLoggedIn(applicationContext) || !SyncConfig.isAutoSyncEnabled(applicationContext)) {
            return Result.success()
        }
        CallSyncManager.syncPendingCalls(applicationContext)
        CallSyncManager.backfillUnuploadedRecordings(applicationContext)
        DeviceMessageSyncManager.syncRecentSms(applicationContext)
        DeviceMessageSyncManager.sendHeartbeat(applicationContext)
        try {
            if (androidx.core.app.NotificationManagerCompat
                    .getEnabledListenerPackages(applicationContext)
                    .contains(applicationContext.packageName)
            ) {
                android.service.notification.NotificationListenerService.requestRebind(
                    android.content.ComponentName(applicationContext, DeviceNotificationListener::class.java)
                )
            }
        } catch (_: Exception) {
        }
        return Result.success()
    }

    companion object {
        private const val UNIQUE_PERIODIC_WORK = "santasa_call_log_periodic_sweep"
        private const val UNIQUE_IMMEDIATE_WORK = "santasa_call_log_immediate_sweep"

        fun schedulePeriodicSweep(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()

            val request = PeriodicWorkRequestBuilder<CallLogSweepWorker>(15, TimeUnit.MINUTES)
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                .build()

            WorkManager.getInstance(context.applicationContext).enqueueUniquePeriodicWork(
                UNIQUE_PERIODIC_WORK,
                ExistingPeriodicWorkPolicy.KEEP,
                request
            )
        }

        fun enqueueImmediateSweep(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()

            val request = OneTimeWorkRequestBuilder<CallLogSweepWorker>()
                .setConstraints(constraints)
                .build()

            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                UNIQUE_IMMEDIATE_WORK,
                ExistingWorkPolicy.KEEP,
                request
            )
        }

        fun cancelPeriodicSweep(context: Context) {
            val wm = WorkManager.getInstance(context.applicationContext)
            wm.cancelUniqueWork(UNIQUE_PERIODIC_WORK)
            wm.cancelUniqueWork(UNIQUE_IMMEDIATE_WORK)
        }
    }
}
