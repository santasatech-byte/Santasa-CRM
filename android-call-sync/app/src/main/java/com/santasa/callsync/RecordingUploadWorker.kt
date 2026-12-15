package com.santasa.callsync

import android.content.ContentUris
import android.content.Context
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import androidx.work.Worker
import androidx.work.WorkerParameters
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody
import okio.BufferedSink
import okio.source
import java.io.IOException
import java.util.Locale

class RecordingUploadWorker(
    appContext: Context,
    params: WorkerParameters
) : Worker(appContext, params) {

    private data class RecordingMatch(
        val uri: Uri,
        val mimeType: String,
        val extension: String,
        val sizeBytes: Long
    )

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
        val maxEpochSec = (callEndMs / 1000L) + 120L

        val match = findMatchingRecording(minEpochSec, maxEpochSec, phone10)
        if (match == null) {
            return if (runAttemptCount < MAX_ATTEMPTS) {
                SyncConfig.appendLog(applicationContext, "Recording not indexed yet for $phone10; retrying")
                Result.retry()
            } else {
                SyncConfig.appendLog(applicationContext, "No OEM recording found for $phone10")
                Result.success()
            }
        }

        val epochSec = callDateMs / 1000L
        val objectPath = "$hospitalCode/${phone10}_${epochSec}_cid-$callId.${match.extension}"
        val uploadUrl = "${SyncConfig.STORAGE_UPLOAD_BASE}/$objectPath"
        val mediaType = match.mimeType.toMediaType()

        val streamingBody = object : RequestBody() {
            override fun contentType(): MediaType = mediaType

            override fun contentLength(): Long =
                if (match.sizeBytes > 0L) match.sizeBytes else -1L

            override fun writeTo(sink: BufferedSink) {
                val input = applicationContext.contentResolver.openInputStream(match.uri)
                    ?: throw IOException("Unable to open recording stream")
                input.use { stream ->
                    stream.source().use { source ->
                        sink.writeAll(source)
                    }
                }
            }
        }

        // Note: NO x-upsert header so Supabase Storage fires AFTER INSERT trigger cleanly
        val request = Request.Builder()
            .url(uploadUrl)
            .addHeader("apikey", SyncConfig.SUPABASE_ANON_KEY)
            .addHeader("Authorization", "Bearer ${SyncConfig.SUPABASE_ANON_KEY}")
            .post(streamingBody)
            .build()

        return try {
            SyncConfig.httpClient.newCall(request).execute().use { response ->
                if (response.isSuccessful) {
                    SyncConfig.appendLog(applicationContext, "Uploaded recording: $objectPath")
                    Result.success()
                } else {
                    val err = response.body?.string().orEmpty()
                    SyncConfig.appendLog(applicationContext, "Upload HTTP ${response.code}: $err")
                    if (response.code in 500..599 && runAttemptCount < MAX_ATTEMPTS) {
                        Result.retry()
                    } else {
                        Result.failure()
                    }
                }
            }
        } catch (e: Exception) {
            SyncConfig.appendLog(applicationContext, "Upload error: ${e.message}")
            if (runAttemptCount < MAX_ATTEMPTS) Result.retry() else Result.failure()
        }
    }

    private fun findMatchingRecording(minEpochSec: Long, maxEpochSec: Long, phone10: String): RecordingMatch? {
        val projection = mutableListOf(
            MediaStore.Audio.Media._ID,
            MediaStore.Audio.Media.DATE_ADDED,
            MediaStore.Audio.Media.DATE_MODIFIED,
            MediaStore.Audio.Media.SIZE,
            MediaStore.Audio.Media.MIME_TYPE,
            MediaStore.Audio.Media.DISPLAY_NAME
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            projection.add(MediaStore.Audio.Media.RELATIVE_PATH)
        }
        @Suppress("DEPRECATION")
        projection.add(MediaStore.Audio.Media.DATA)

        // ponytail: widen lookback by 30m so delayed MediaStore scans / batch queues still find the OEM file
        val selection = "${MediaStore.Audio.Media.DATE_MODIFIED} >= ? AND ${MediaStore.Audio.Media.SIZE} > 0"
        val selectionArgs = arrayOf((minEpochSec - 1800L).toString())

        var phoneFallbackMatch: RecordingMatch? = null
        val fallbackMinSec = minEpochSec - 300L
        val fallbackMaxSec = maxEpochSec + 1800L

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
            val sizeIdx = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.SIZE)
            val mimeIdx = cursor.getColumnIndex(MediaStore.Audio.Media.MIME_TYPE)
            val nameIdx = cursor.getColumnIndex(MediaStore.Audio.Media.DISPLAY_NAME)
            val relIdx = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                cursor.getColumnIndex(MediaStore.Audio.Media.RELATIVE_PATH)
            } else {
                -1
            }
            @Suppress("DEPRECATION")
            val dataIdx = cursor.getColumnIndex(MediaStore.Audio.Media.DATA)

            while (cursor.moveToNext()) {
                val relPath = if (relIdx >= 0) cursor.getString(relIdx).orEmpty() else ""
                val dataPath = if (dataIdx >= 0) cursor.getString(dataIdx).orEmpty() else ""
                val combinedPath = "$relPath/$dataPath".replace('\\', '/').lowercase(Locale.US)

                val matchesOemPath = OEM_PATH_MARKERS.any { marker -> combinedPath.contains(marker) }
                if (!matchesOemPath) continue

                val dateAdded = cursor.getLong(addedIdx)
                val dateModified = cursor.getLong(modIdx)
                val inWindow = (dateAdded in minEpochSec..maxEpochSec) ||
                    (dateModified in minEpochSec..maxEpochSec)

                val displayName = if (nameIdx >= 0) cursor.getString(nameIdx).orEmpty() else ""
                val digitsInName = displayName.filter { it.isDigit() }
                val matchesPhoneInName = phone10.length == 10 && digitsInName.contains(phone10) &&
                    ((dateAdded in fallbackMinSec..fallbackMaxSec) || (dateModified in fallbackMinSec..fallbackMaxSec))

                if (!inWindow && !matchesPhoneInName) continue

                val id = cursor.getLong(idIdx)
                val sizeBytes = cursor.getLong(sizeIdx)
                val rawMime = if (mimeIdx >= 0) cursor.getString(mimeIdx).orEmpty() else ""
                val (mimeType, ext) = resolveAudioFormat(rawMime, displayName)
                val uri = ContentUris.withAppendedId(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, id)
                val candidate = RecordingMatch(uri, mimeType, ext, sizeBytes)

                if (inWindow) return candidate
                if (phoneFallbackMatch == null) phoneFallbackMatch = candidate
            }
        }
        return phoneFallbackMatch
    }

    private fun resolveAudioFormat(rawMime: String, displayName: String): Pair<String, String> {
        val mime = rawMime.lowercase(Locale.US)
        val name = displayName.lowercase(Locale.US)
        return when {
            mime.contains("amr") || name.endsWith(".amr") -> "audio/amr" to "amr"
            mime.contains("3gpp") || name.endsWith(".3gp") -> "audio/3gpp" to "3gp"
            mime.contains("mpeg") || name.endsWith(".mp3") -> "audio/mpeg" to "mp3"
            mime.contains("wav") || name.endsWith(".wav") -> "audio/wav" to "wav"
            mime.contains("ogg") || name.endsWith(".ogg") -> "audio/ogg" to "ogg"
            mime.contains("aac") || name.endsWith(".aac") -> "audio/aac" to "aac"
            else -> "audio/mp4" to "m4a"
        }
    }

    companion object {
        const val KEY_CALL_ID = "call_id"
        const val KEY_PHONE10 = "phone10"
        const val KEY_HOSPITAL_CODE = "hospital_code"
        const val KEY_CALL_DATE_MS = "call_date_ms"
        const val KEY_DURATION_SEC = "duration_sec"

        private const val MAX_ATTEMPTS = 12

        private val OEM_PATH_MARKERS = listOf(
            "recordings/call",
            "call recordings",
            "call_rec",
            "record/call",
            "callrecordings",
            "sound_recorder/call",
            "miui/sound_recorder"
        )
    }
}
