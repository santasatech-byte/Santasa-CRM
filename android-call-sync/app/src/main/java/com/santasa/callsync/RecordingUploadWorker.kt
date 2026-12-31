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
import java.security.MessageDigest
import java.util.Locale

class RecordingUploadWorker(
    appContext: Context,
    params: WorkerParameters
) : Worker(appContext, params) {

    private data class RecordingMatch(
        val mediaId: Long,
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
        val callEndEpochSec = callEndMs / 1000L
        val minEpochSec = (callDateMs / 1000L) - 5L
        val maxEpochSec = callEndEpochSec + 40L

        val match = findMatchingRecording(minEpochSec, maxEpochSec, callEndEpochSec, durationSec, phone10, callId)
        if (match == null) {
            return if (runAttemptCount < MAX_ATTEMPTS) {
                SyncConfig.appendLog(applicationContext, "Recording not indexed yet for $phone10; retrying")
                Result.retry()
            } else {
                SyncConfig.appendLog(applicationContext, "No OEM recording found for $phone10")
                Result.success()
            }
        }

        // Atomically claim mediaId BEFORE sleeping/uploading so parallel workers cannot grab the same file
        if (!SyncConfig.tryClaimMedia(applicationContext, match.mediaId, callId)) {
            return if (runAttemptCount < MAX_ATTEMPTS) {
                SyncConfig.appendLog(applicationContext, "Media ${match.mediaId} already claimed; retrying $phone10")
                Result.retry()
            } else {
                SyncConfig.appendLog(applicationContext, "Media ${match.mediaId} claimed by another call; skipping $phone10")
                Result.success()
            }
        }

        // Wait briefly and verify file size is stable ONLY when both reads return valid positive sizes
        val initialSize = queryCurrentSize(match.uri)
        try { Thread.sleep(1500L) } catch (_: InterruptedException) {}
        val stableSize = queryCurrentSize(match.uri)
        if (initialSize > 0L && stableSize > 0L && stableSize != initialSize && runAttemptCount < MAX_ATTEMPTS) {
            SyncConfig.releaseMediaClaim(applicationContext, match.mediaId, callId)
            SyncConfig.appendLog(applicationContext, "Recording still finalizing for $phone10; retrying")
            return Result.retry()
        }

        // Compute content SHA-256 to prevent duplicate uploads of identical audio bytes across calls/numbers
        val contentHash = computeSha256(match.uri)
        if (contentHash == null) {
            SyncConfig.releaseMediaClaim(applicationContext, match.mediaId, callId)
            return if (runAttemptCount < MAX_ATTEMPTS) {
                SyncConfig.appendLog(applicationContext, "Unable to hash recording for $phone10; retrying")
                Result.retry()
            } else {
                SyncConfig.appendLog(applicationContext, "Failed to read recording for hashing: $phone10")
                Result.failure()
            }
        }
        if (SyncConfig.isContentHashClaimedByOther(applicationContext, contentHash, callId) ||
            !SyncConfig.tryClaimContentHash(applicationContext, contentHash, callId)
        ) {
            SyncConfig.releaseMediaClaim(applicationContext, match.mediaId, callId)
            SyncConfig.appendLog(applicationContext, "Duplicate audio hash skipped for $phone10 (mediaId=${match.mediaId})")
            return Result.success()
        }

        val epochSec = callDateMs / 1000L
        val objectPath = "$hospitalCode/${phone10}_${epochSec}_cid-$callId.${match.extension}"
        val uploadUrl = "${SyncConfig.STORAGE_UPLOAD_BASE}/$objectPath"
        val mediaType = match.mimeType.toMediaType()
        val finalContentLen = when {
            stableSize > 0L -> stableSize
            match.sizeBytes > 0L -> match.sizeBytes
            else -> -1L
        }

        val streamingBody = object : RequestBody() {
            override fun contentType(): MediaType = mediaType

            override fun contentLength(): Long =
                if (finalContentLen > 0L) finalContentLen else -1L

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
                    SyncConfig.markMediaClaimed(applicationContext, match.mediaId, callId)
                    SyncConfig.markContentHashClaimed(applicationContext, contentHash, callId)
                    SyncConfig.appendLog(applicationContext, "Uploaded recording: $objectPath")
                    Result.success()
                } else {
                    SyncConfig.releaseMediaClaim(applicationContext, match.mediaId, callId)
                    SyncConfig.releaseContentHashClaim(applicationContext, contentHash, callId)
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
            SyncConfig.releaseMediaClaim(applicationContext, match.mediaId, callId)
            SyncConfig.releaseContentHashClaim(applicationContext, contentHash, callId)
            SyncConfig.appendLog(applicationContext, "Upload error: ${e.message}")
            if (runAttemptCount < MAX_ATTEMPTS) Result.retry() else Result.failure()
        }
    }

    private data class ScoredCandidate(
        val match: RecordingMatch,
        val phoneMatched: Boolean,
        val durationDiffSec: Long,
        val timeDiffSec: Long
    )

    private fun findMatchingRecording(
        minEpochSec: Long,
        maxEpochSec: Long,
        callEndEpochSec: Long,
        callDurationSec: Long,
        phone10: String,
        callId: String
    ): RecordingMatch? {
        val projection = mutableListOf(
            MediaStore.Audio.Media._ID,
            MediaStore.Audio.Media.DATE_ADDED,
            MediaStore.Audio.Media.DATE_MODIFIED,
            MediaStore.Audio.Media.DURATION,
            MediaStore.Audio.Media.SIZE,
            MediaStore.Audio.Media.MIME_TYPE,
            MediaStore.Audio.Media.DISPLAY_NAME
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            projection.add(MediaStore.Audio.Media.RELATIVE_PATH)
        }
        @Suppress("DEPRECATION")
        projection.add(MediaStore.Audio.Media.DATA)

        // Tightened window prevents unrecorded calls from stealing an earlier/later call's recording
        val fallbackMinSec = minEpochSec - 120L
        val fallbackMaxSec = maxEpochSec + 300L
        val selection = "${MediaStore.Audio.Media.DATE_MODIFIED} >= ? AND ${MediaStore.Audio.Media.SIZE} > 0"
        val selectionArgs = arrayOf(fallbackMinSec.toString())

        val candidates = mutableListOf<ScoredCandidate>()
        val phoneRegex = Regex("\\d{10,}")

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
            val durIdx = cursor.getColumnIndex(MediaStore.Audio.Media.DURATION)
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

                val id = cursor.getLong(idIdx)
                if (SyncConfig.isMediaClaimedByOther(applicationContext, id, callId)) continue

                val displayName = if (nameIdx >= 0) cursor.getString(nameIdx).orEmpty() else ""
                val phoneNumbersInName = phoneRegex.findAll(displayName)
                    .map { it.value.takeLast(10) }
                    .toList()
                // Reject if filename explicitly carries another caller's 10-digit number
                if (phoneNumbersInName.isNotEmpty() && phone10.length == 10 && !phoneNumbersInName.contains(phone10)) {
                    continue
                }

                val dateAdded = cursor.getLong(addedIdx)
                val dateModified = cursor.getLong(modIdx)
                val inWindow = (dateAdded in minEpochSec..maxEpochSec) ||
                    (dateModified in minEpochSec..maxEpochSec)
                val matchesPhoneInName = phone10.length == 10 && phoneNumbersInName.contains(phone10) &&
                    ((dateAdded in fallbackMinSec..fallbackMaxSec) || (dateModified in fallbackMinSec..fallbackMaxSec))

                if (!inWindow && !matchesPhoneInName) continue

                val recDurSec = if (durIdx >= 0) (cursor.getLong(durIdx) / 1000L) else 0L
                val durDiff = if (recDurSec > 0L && callDurationSec > 0L) {
                    kotlin.math.abs(recDurSec - callDurationSec)
                } else {
                    Long.MAX_VALUE / 2
                }
                // Enforce duration tolerance even when filename matches the phone number
                val maxAllowedDurDiff = if (matchesPhoneInName) 25L else 20L
                if (recDurSec > 0L && callDurationSec > 0L && durDiff > maxAllowedDurDiff) {
                    continue
                }

                val timeRef = if (dateModified > 0L) dateModified else dateAdded
                val timeDiff = kotlin.math.abs(timeRef - callEndEpochSec)
                val sizeBytes = cursor.getLong(sizeIdx)
                val rawMime = if (mimeIdx >= 0) cursor.getString(mimeIdx).orEmpty() else ""
                val (mimeType, ext) = resolveAudioFormat(rawMime, displayName)
                val uri = ContentUris.withAppendedId(MediaStore.Audio.Media.EXTERNAL_CONTENT_URI, id)

                candidates.add(
                    ScoredCandidate(
                        match = RecordingMatch(id, uri, mimeType, ext, sizeBytes),
                        phoneMatched = matchesPhoneInName,
                        durationDiffSec = durDiff,
                        timeDiffSec = timeDiff
                    )
                )
            }
        }

        return candidates.minWithOrNull(
            compareBy<ScoredCandidate> { !it.phoneMatched }
                .thenBy { it.durationDiffSec }
                .thenBy { it.timeDiffSec }
        )?.match
    }

    private fun computeSha256(uri: Uri): String? {
        return try {
            val digest = MessageDigest.getInstance("SHA-256")
            val buffer = ByteArray(8192)
            val input = applicationContext.contentResolver.openInputStream(uri) ?: return null
            input.use { stream ->
                var read = stream.read(buffer)
                while (read != -1) {
                    digest.update(buffer, 0, read)
                    read = stream.read(buffer)
                }
            }
            digest.digest().joinToString("") { "%02x".format(it) }
        } catch (_: Exception) {
            null
        }
    }

    private fun queryCurrentSize(uri: Uri): Long {
        try {
            applicationContext.contentResolver.query(
                uri,
                arrayOf(MediaStore.Audio.Media.SIZE),
                null,
                null,
                null
            )?.use { c ->
                if (c.moveToFirst()) {
                    val idx = c.getColumnIndex(MediaStore.Audio.Media.SIZE)
                    if (idx >= 0) {
                        val s = c.getLong(idx)
                        if (s > 0L) return s
                    }
                }
            }
        } catch (_: Exception) {
        }
        return try {
            applicationContext.contentResolver.openAssetFileDescriptor(uri, "r")?.use { afd ->
                afd.length
            } ?: -1L
        } catch (_: Exception) {
            -1L
        }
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

        private const val MAX_ATTEMPTS = 15

        private val OEM_PATH_MARKERS = listOf(
            "recordings/call",
            "recordings/call recordings",
            "call recordings",
            "call_rec",
            "call_record",
            "call_recording",
            "callrecord",
            "callrec",
            "record/call",
            "record/callrecording",
            "recordings/record",
            "callrecordings",
            "sound_recorder/call",
            "sound_recorder/call_rec",
            "soundrecorder/call",
            "miui/sound_recorder",
            "coloros/record",
            "oplus/record",
            "sounds/call",
            "voice recorder/call"
        )
    }
}
