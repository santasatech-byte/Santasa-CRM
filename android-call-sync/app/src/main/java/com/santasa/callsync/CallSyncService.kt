package com.santasa.callsync

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.provider.CallLog
import android.telephony.PhoneStateListener
import android.telephony.TelephonyCallback
import android.telephony.TelephonyManager
import androidx.annotation.RequiresApi
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.workDataOf
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class CallSyncService : Service() {

    private val executor = Executors.newSingleThreadExecutor()
    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .build()

    private lateinit var telephonyManager: TelephonyManager
    private var modernCallback: TelephonyCallback? = null

    @Suppress("DEPRECATION")
    private var legacyListener: PhoneStateListener? = null

    @Volatile
    private var wasInCall = false

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
        telephonyManager = getSystemService(TELEPHONY_SERVICE) as TelephonyManager
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val notification = buildNotification()
        ServiceCompat.startForeground(
            this,
            NOTIFICATION_ID,
            notification,
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        )
        registerCallStateListener()
        SyncConfig.setServiceRunning(this, true)
        SyncConfig.appendLog(
            this,
            "Service started (${SyncConfig.getHospitalCode(this)} / ${SyncConfig.getDeskLabel(this)})"
        )
        return START_STICKY
    }

    override fun onDestroy() {
        unregisterCallStateListener()
        SyncConfig.setServiceRunning(this, false)
        SyncConfig.appendLog(this, "Service stopped")
        executor.shutdownNow()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun createNotificationChannel() {
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Santasa Call Sync",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Monitors call completion and syncs to Santasa CRM"
        }
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(channel)
    }

    private fun buildNotification(): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val hosp = SyncConfig.getHospitalCode(this)
        val desk = SyncConfig.getDeskLabel(this)
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Santasa Call Sync Active")
            .setContentText("$hosp • $desk")
            .setSmallIcon(R.drawable.ic_call_sync)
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
                    executor.execute { syncNewestCallAfterDelay() }
                }
            }
        }
    }

    private fun syncNewestCallAfterDelay() {
        try {
            Thread.sleep(2000L)
        } catch (_: InterruptedException) {
            return
        }

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.READ_CALL_LOG)
            != PackageManager.PERMISSION_GRANTED
        ) {
            SyncConfig.appendLog(this, "Skipped sync: READ_CALL_LOG not granted")
            return
        }

        val projection = arrayOf(
            CallLog.Calls.NUMBER,
            CallLog.Calls.TYPE,
            CallLog.Calls.DURATION,
            CallLog.Calls.DATE
        )

        var rawNumber = ""
        var callType = 0
        var durationSec = 0L
        var callDateMs = 0L

        contentResolver.query(
            CallLog.Calls.CONTENT_URI,
            projection,
            null,
            null,
            "${CallLog.Calls.DATE} DESC"
        )?.use { cursor ->
            if (!cursor.moveToFirst()) {
                SyncConfig.appendLog(this, "CallLog empty")
                return
            }
            rawNumber = cursor.getString(cursor.getColumnIndexOrThrow(CallLog.Calls.NUMBER)) ?: ""
            callType = cursor.getInt(cursor.getColumnIndexOrThrow(CallLog.Calls.TYPE))
            durationSec = cursor.getLong(cursor.getColumnIndexOrThrow(CallLog.Calls.DURATION))
            callDateMs = cursor.getLong(cursor.getColumnIndexOrThrow(CallLog.Calls.DATE))
        } ?: run {
            SyncConfig.appendLog(this, "CallLog query returned null")
            return
        }

        val digits = rawNumber.filter { it.isDigit() }
        if (digits.length < 10) {
            SyncConfig.appendLog(this, "Skipped short number: $rawNumber")
            return
        }
        val phone10 = digits.takeLast(10)

        if (callDateMs <= SyncConfig.getLastSyncedCallDate(this)) {
            return
        }
        SyncConfig.setLastSyncedCallDate(this, callDateMs)

        val hospitalCode = SyncConfig.getHospitalCode(this)
        val deskLabel = SyncConfig.getDeskLabel(this)
        val direction = if (callType == CallLog.Calls.OUTGOING_TYPE) "outbound" else "inbound"
        val status = if (durationSec > 0) "Completed" else "Missed"

        val payload = JSONObject().apply {
            put("p_phone", phone10)
            put("p_hospital_code", hospitalCode)
            put("p_direction", direction)
            put("p_duration", durationSec.toString())
            put("p_notes", "Desk: $deskLabel")
            put("p_call_id", JSONObject.NULL)
            put("p_status", status)
        }

        val request = Request.Builder()
            .url(SyncConfig.RPC_SYNC_MOBILE_CALL)
            .addHeader("apikey", SyncConfig.SUPABASE_ANON_KEY)
            .addHeader("Authorization", "Bearer ${SyncConfig.SUPABASE_ANON_KEY}")
            .addHeader("Content-Type", "application/json")
            .post(payload.toString().toRequestBody("application/json; charset=utf-8".toMediaType()))
            .build()

        try {
            httpClient.newCall(request).execute().use { response ->
                val body = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    SyncConfig.appendLog(this, "RPC HTTP ${response.code}: $phone10")
                    return
                }
                val json = JSONObject(body)
                if (!json.optBoolean("success", false)) {
                    SyncConfig.appendLog(this, "RPC rejected $phone10: ${json.optString("error")}")
                    return
                }
                val callId = json.optString("call_id", "")
                SyncConfig.appendLog(
                    this,
                    "Synced $direction $status ($durationSec s) $phone10 -> cid=${callId.take(8)}"
                )

                if (durationSec > 0 && callId.isNotBlank()) {
                    enqueueRecordingUpload(callId, phone10, hospitalCode, callDateMs, durationSec)
                }
            }
        } catch (e: Exception) {
            SyncConfig.appendLog(this, "RPC error ($phone10): ${e.message}")
        }
    }

    private fun enqueueRecordingUpload(
        callId: String,
        phone10: String,
        hospitalCode: String,
        callDateMs: Long,
        durationSec: Long
    ) {
        val data = workDataOf(
            RecordingUploadWorker.KEY_CALL_ID to callId,
            RecordingUploadWorker.KEY_PHONE10 to phone10,
            RecordingUploadWorker.KEY_HOSPITAL_CODE to hospitalCode,
            RecordingUploadWorker.KEY_CALL_DATE_MS to callDateMs,
            RecordingUploadWorker.KEY_DURATION_SEC to durationSec
        )

        val request = OneTimeWorkRequestBuilder<RecordingUploadWorker>()
            .setConstraints(
                Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .build()
            )
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
            .setInputData(data)
            .build()

        WorkManager.getInstance(applicationContext).enqueue(request)
    }

    companion object {
        private const val CHANNEL_ID = "call_sync_channel"
        private const val NOTIFICATION_ID = 1001
    }
}
