package com.santasa.callsync

import android.content.ContentUris
import android.content.Context
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import androidx.work.Worker
import androidx.work.WorkerParameters
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.Locale
import java.util.concurrent.TimeUnit

class RecordingUploadWorker(
    appContext: Context,
    params: WorkerParameters
) : Worker(appContext, params) {

    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .writeTimeout(60, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .build()

    override fun doWork(): Result {
        val callId = inputData.getString(KEY_CALL_ID).orEmpty()
        val phone10 = inputData.getString(KEY_PHONE10).orEmpty()
        val hospitalCode = inputData.getString(KEY_HOSPITAL_CODE).orEmpty().ifBlank { "SSM" }
        val callDateMs = inputData.getLong(KEY_CALL_DATE_MS, 0L)
        val durationSec = inputData.getLong(KEY_DURATION_SEC, 0L)

        if (callId.isBlank() || phone10.length < 10 || callDateMs <= 0L) {
            return Result.failure()
        }

        val callEndMs = callDateMs + (durationSec * 1000L)
        val minEpochSec = (callDateMs / 1000L) - 5L
        val maxEpochSec = (callEndMs / 1000L) + 30L

        val recordingUri = findMatchingRecording(minEpochSec, maxEpochSec)
        if (recordingUri == null) {
            return if (runAttemptCount < 3) {
                SyncConfig.appendLog(applicationContext, "Recording not indexed yet for $phone10; retrying")
                Result.retry()
            } else {
                SyncConfig.appendLog(applicationContext, "No OEM recording found for $phone10")
                Result.success()
            }
        }

        val audioBytes = try {
            applicationContext.contentResolver.openInputStream(recordingUri)?.use { it.readBytes() }
        } catch (e: Exception) {
            SyncConfig.appendLog(applicationContext, "Read audio failed: ${e.message}")
            return Result.retry()
        }

        if (audioBytes == null || audioBytes.isEmpty()) {
            return if (runAttemptCount < 3) Result.retry() else Result.failure()
        }

        val epochSec = callDateMs / 1000L
        val objectPath = "$hospitalCode/${phone10}_${epochSec}_cid-$callId.m4a"
        val uploadUrl = "${SyncConfig.STORAGE_UPLOAD_BASE}/$objectPath"

        // Note: NO x-upsert header so Supabase Storage fires AFTER INSERT trigger cleanly
        val request = Request.Builder()
            .url(uploadUrl)
            .addHeader("apikey", SyncConfig.SUPABASE_ANON_KEY)
            .addHeader("Authorization", "Bearer ${SyncConfig.SUPABASE_ANON_KEY}")
            .post(audioBytes.toRequestBody("audio/mp4".toMediaType()))
            .build()

        return try {
            httpClient.newCall(request).execute().use { response ->
                if (response.isSuccessful) {
                    SyncConfig.appendLog(applicationContext, "Uploaded recording: $objectPath")
                    Result.success()
                } else {
                    val err = response.body?.string().orEmpty()
                    SyncConfig.appendLog(applicationContext, "Upload HTTP ${response.code}: $err")
                    if (response.code in 500..599 && runAttemptCount < 3) Result.retry() else Result.failure()
                }
            }
        } catch (e: Exception) {
            SyncConfig.appendLog(applicationContext, "Upload error: ${e.message}")
            if (runAttemptCount < 3) Result.retry() else Result.failure()
        }
    }

    private fun findMatchingRecording(minEpochSec: Long, maxEpochSec: Long): Uri? {
        val projection = mutableListOf(
            MediaStore.Audio.Media._ID,
            MediaStore.Audio.Media.DATE_ADDED,
            MediaStore.Audio.Media.DATE_MODIFIED,
            MediaStore.Audio.Media.SIZE
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            projection.add(MediaStore.Audio.Media.RELATIVE_PATH)
        }
        @Suppress("DEPRECATION")
        projection.add(MediaStore.Audio.Media.DATA)

        val selection = "${MediaStore.Audio.Media.DATE_MODIFIED} >= ? AND ${MediaStore.Audio.Media.SIZE} > 0"
        val selectionArgs = arrayOf((minEpochSec - 60L).toString())

        applicationContext.contentResolver.query(
            MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
            projection.toTypedArray(),
            selection,
            selectionArgs,
            "${MediaStore.Audio.Media.DATE_MODIFIED} DESC"
        )?.use { cursor ->
            val idIdx = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media._ID)
            val addedIdx = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.DATE_ADDED)
            val modIdx = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.DATE_MODIFIED)
            val relIdx = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                cursor.getColumnIndex(MediaStore.Audio.Media.RELATIVE_PATH)
            } else {
                -1
            }
            @Suppress("DEPRECATION")
            val dataIdx = cursor.getColumnIndex(MediaStore.Audio.Media.DATA)

            while (cursor.moveToNext()) {
                val dateAdded = cursor.getLong(addedIdx)
                val dateModified = cursor.getLong(modIdx)
                val inWindow = (dateAdded in minEpochSec..maxEpochSec) ||
                    (dateModified in minEpochSec..maxEpochSec)
                if (!inWindow) continue

                val relPath = if (relIdx >= 0) cursor.getString(relIdx).orEmpty() else ""
                val dataPath = if (dataIdx >= 0) cursor.getString(dataIdx).orEmpty() else ""
                val combinedPath = "$relPath/$dataPath".replace('\\', '/').lowercase(Locale.US)

                val matchesOemPath = OEM_PATH_MARKERS.any { marker -> combinedPath.contains(marker) }
                if (matchesOemPath) {
                    val id = cursor.getLong(idIdx)
                    return ContentUris.withAppendedId(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, id)
                }
            }
        }
        return null
    }

    companion object {
        const val KEY_CALL_ID = "call_id"
        const val KEY_PHONE10 = "phone10"
        const val KEY_HOSPITAL_CODE = "hospital_code"
        const val KEY_CALL_DATE_MS = "call_date_ms"
        const val KEY_DURATION_SEC = "duration_sec"

        private val OEM_PATH_MARKERS = listOf(
            "recordings/call",
            "call recordings",
            "call_rec"
        )
    }
}
