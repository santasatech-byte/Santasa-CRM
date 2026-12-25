package com.santasa.callsync

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.PowerManager
import android.provider.CallLog
import androidx.core.content.ContextCompat
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.workDataOf
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

object CallSyncManager {

    private const val OVERLAP_WINDOW_MS = 60_000L
    private const val INITIAL_LOOKBACK_MS = 15 * 60_000L
    private const val MAX_LOOKBACK_MS = 24 * 60 * 60_000L
    private const val WAKE_LOCK_TIMEOUT_MS = 30_000L

    private val syncLock = ReentrantLock()

    private data class CallRecord(
        val rowId: Long,
        val phone10: String,
        val callType: Int,
        val durationSec: Long,
        val callDateMs: Long
    )

    fun syncPendingCalls(context: Context) {
        val appContext = context.applicationContext
        if (!SyncConfig.isLoggedIn(appContext)) {
            return
        }
        if (ContextCompat.checkSelfPermission(appContext, Manifest.permission.READ_CALL_LOG)
            != PackageManager.PERMISSION_GRANTED
        ) {
            SyncConfig.appendLog(appContext, "Skipped sync: READ_CALL_LOG not granted")
            return
        }

        syncLock.withLock {
            val pm = appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
            val wakeLock = pm?.newWakeLock(
                PowerManager.PARTIAL_WAKE_LOCK,
                "SantasaCallSync:SyncLock"
            )?.apply {
                setReferenceCounted(false)
                acquire(WAKE_LOCK_TIMEOUT_MS)
            }

            try {
                val records = queryPendingCalls(appContext)
                for (record in records) {
                    val dedupKey = "${record.rowId}_${record.phone10}_${record.callDateMs}"
                    if (SyncConfig.isCallSynced(appContext, dedupKey)) {
                        continue
                    }
                    syncSingleCall(appContext, record, dedupKey)
                }
            } finally {
                if (wakeLock?.isHeld == true) {
                    wakeLock.release()
                }
            }
        }
    }

    private fun queryPendingCalls(context: Context): List<CallRecord> {
        val now = System.currentTimeMillis()
        val lastWatermark = SyncConfig.getLastSyncedCallDate(context)
        val rawSince = if (lastWatermark > 0L) {
            lastWatermark - OVERLAP_WINDOW_MS
        } else {
            now - INITIAL_LOOKBACK_MS
        }
        val sinceMs = maxOf(rawSince, now - MAX_LOOKBACK_MS).coerceAtLeast(0L)

        val projection = arrayOf(
            CallLog.Calls._ID,
            CallLog.Calls.NUMBER,
            CallLog.Calls.TYPE,
            CallLog.Calls.DURATION,
            CallLog.Calls.DATE
        )

        val results = mutableListOf<CallRecord>()
        context.contentResolver.query(
            CallLog.Calls.CONTENT_URI,
            projection,
            "${CallLog.Calls.DATE} >= ?",
            arrayOf(sinceMs.toString()),
            "${CallLog.Calls.DATE} ASC"
        )?.use { cursor ->
            val idIdx = cursor.getColumnIndexOrThrow(CallLog.Calls._ID)
            val numIdx = cursor.getColumnIndexOrThrow(CallLog.Calls.NUMBER)
            val typeIdx = cursor.getColumnIndexOrThrow(CallLog.Calls.TYPE)
            val durIdx = cursor.getColumnIndexOrThrow(CallLog.Calls.DURATION)
            val dateIdx = cursor.getColumnIndexOrThrow(CallLog.Calls.DATE)

            while (cursor.moveToNext()) {
                val rawNumber = cursor.getString(numIdx) ?: ""
                val digits = rawNumber.filter { it.isDigit() }
                if (digits.length < 10) continue

                results.add(
                    CallRecord(
                        rowId = cursor.getLong(idIdx),
                        phone10 = digits.takeLast(10),
                        callType = cursor.getInt(typeIdx),
                        durationSec = cursor.getLong(durIdx),
                        callDateMs = cursor.getLong(dateIdx)
                    )
                )
            }
        } ?: run {
            SyncConfig.appendLog(context, "CallLog query returned null")
        }

        return results
    }

    private fun syncSingleCall(context: Context, record: CallRecord, dedupKey: String) {
        val hospitalCode = SyncConfig.getHospitalCode(context)
        val deskLabel = SyncConfig.getDeskLabel(context)
        val deviceId = SyncConfig.getDeviceId(context)
        val direction = if (record.callType == CallLog.Calls.OUTGOING_TYPE) "outbound" else "inbound"
        val status = if (record.durationSec > 0) "Completed" else "Missed"

        val payload = JSONObject().apply {
            put("p_phone", record.phone10)
            put("p_hospital_code", hospitalCode)
            put("p_direction", direction)
            put("p_duration", record.durationSec.toString())
            put("p_notes", "Desk: $deskLabel")
            put("p_call_id", JSONObject.NULL)
            put("p_status", status)
            put("p_device_id", deviceId)
            put("p_desk_label", deskLabel)
        }

        val request = Request.Builder()
            .url(SyncConfig.RPC_SYNC_MOBILE_CALL)
            .addHeader("apikey", SyncConfig.SUPABASE_ANON_KEY)
            .addHeader("Authorization", "Bearer ${SyncConfig.SUPABASE_ANON_KEY}")
            .addHeader("Content-Type", "application/json")
            .post(payload.toString().toRequestBody("application/json; charset=utf-8".toMediaType()))
            .build()

        try {
            SyncConfig.httpClient.newCall(request).execute().use { response ->
                val body = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    SyncConfig.appendLog(context, "RPC HTTP ${response.code}: ${record.phone10}")
                    // 4xx client errors won't succeed on retry; mark synced to avoid blocking queue.
                    // 5xx server errors remain unsynced so the next sweep retries.
                    if (response.code in 400..499) {
                        SyncConfig.markCallSynced(context, dedupKey)
                    }
                    return
                }

                val json = JSONObject(body)
                if (!json.optBoolean("success", false)) {
                    SyncConfig.appendLog(
                        context,
                        "RPC rejected ${record.phone10}: ${json.optString("error")}"
                    )
                    SyncConfig.markCallSynced(context, dedupKey)
                    return
                }

                SyncConfig.markCallSynced(context, dedupKey)
                val prevWatermark = SyncConfig.getLastSyncedCallDate(context)
                if (record.callDateMs > prevWatermark) {
                    SyncConfig.setLastSyncedCallDate(context, record.callDateMs)
                }

                val callId = json.optString("call_id", "")
                SyncConfig.appendLog(
                    context,
                    "Synced $direction $status (${record.durationSec}s) ${record.phone10} -> cid=${callId.take(8)}"
                )

                if (record.durationSec > 0 && callId.isNotBlank()) {
                    enqueueRecordingUpload(
                        context,
                        callId,
                        record.phone10,
                        hospitalCode,
                        record.callDateMs,
                        record.durationSec
                    )
                }
            }
        } catch (e: Exception) {
            SyncConfig.appendLog(context, "RPC error (${record.phone10}): ${e.message}")
        }
    }

    private fun enqueueRecordingUpload(
        context: Context,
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
            .setInitialDelay(4, TimeUnit.SECONDS)
            .setConstraints(
                Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .build()
            )
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
            .setInputData(data)
            .build()

        WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
            "upload_$callId",
            ExistingWorkPolicy.KEEP,
            request
        )
    }
}
