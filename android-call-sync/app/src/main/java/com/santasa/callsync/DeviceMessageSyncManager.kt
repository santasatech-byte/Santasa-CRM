package com.santasa.callsync

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.provider.Telephony
import androidx.core.content.ContextCompat
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

object DeviceMessageSyncManager {

    private const val SMS_LOOKBACK_MS = 24 * 60 * 60_000L
    private const val MAX_SMS_PER_SWEEP = 50
    private const val MAX_PREVIEW_CHARS = 300

    private val smsSyncLock = ReentrantLock()
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    fun formatIsoUtc(timestampMs: Long): String {
        val sdf = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
        sdf.timeZone = TimeZone.getTimeZone("UTC")
        return sdf.format(Date(timestampMs))
    }

    fun truncatePreview(text: String?): String {
        val clean = text?.trim().orEmpty()
        if (clean.length <= MAX_PREVIEW_CHARS) return clean
        return clean.take(MAX_PREVIEW_CHARS - 3) + "..."
    }

    fun syncMessage(
        context: Context,
        channel: String,
        direction: String,
        senderName: String?,
        senderContact: String?,
        subject: String?,
        messagePreview: String?,
        externalKey: String,
        occurredAtMs: Long
    ) {
        val appContext = context.applicationContext
        if (!SyncConfig.isLoggedIn(appContext)) return
        if (externalKey.isBlank()) return
        if (SyncConfig.isMessageSynced(appContext, externalKey)) return

        val hospitalCode = SyncConfig.getHospitalCode(appContext)
        val deviceId = SyncConfig.getDeviceId(appContext)
        val deskLabel = SyncConfig.getDeskLabel(appContext)
        val userEmail = SyncConfig.getUserEmail(appContext)
        val preview = truncatePreview(messagePreview)
        val occurredAtIso = formatIsoUtc(occurredAtMs)

        postDeviceMessage(
            context = appContext,
            hospitalCode = hospitalCode,
            deviceId = deviceId,
            deskLabel = deskLabel,
            userEmail = userEmail,
            channel = channel,
            direction = direction,
            senderName = senderName?.trim().orEmpty(),
            senderContact = senderContact?.trim().orEmpty(),
            subject = subject?.trim()?.takeIf { it.isNotBlank() },
            messagePreview = preview,
            externalKey = externalKey,
            occurredAtIso = occurredAtIso
        )
    }

    fun postDeviceMessage(
        context: Context,
        hospitalCode: String,
        deviceId: String,
        deskLabel: String,
        userEmail: String,
        channel: String,
        direction: String,
        senderName: String,
        senderContact: String,
        subject: String?,
        messagePreview: String,
        externalKey: String,
        occurredAtIso: String
    ) {
        val appContext = context.applicationContext
        val cleanPreview = truncatePreview(messagePreview)

        val payload = JSONObject().apply {
            put("p_hospital_code", hospitalCode)
            put("p_device_id", deviceId)
            put("p_desk_label", deskLabel)
            put("p_executive_email", userEmail.ifBlank { JSONObject.NULL })
            put("p_channel", channel)
            put("p_direction", direction)
            put("p_sender_name", senderName.ifBlank { JSONObject.NULL })
            put("p_sender_contact", senderContact.ifBlank { JSONObject.NULL })
            put("p_subject", subject?.takeIf { it.isNotBlank() } ?: JSONObject.NULL)
            put("p_message_preview", cleanPreview)
            put("p_external_key", externalKey)
            put("p_occurred_at", occurredAtIso)
        }

        val request = Request.Builder()
            .url(SyncConfig.RPC_SYNC_DEVICE_MESSAGE)
            .addHeader("apikey", SyncConfig.SUPABASE_ANON_KEY)
            .addHeader("Authorization", "Bearer ${SyncConfig.SUPABASE_ANON_KEY}")
            .addHeader("Content-Type", "application/json")
            .post(payload.toString().toRequestBody(jsonMediaType))
            .build()

        try {
            SyncConfig.httpClient.newCall(request).execute().use { response ->
                val body = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    SyncConfig.appendLog(
                        appContext,
                        "Msg RPC HTTP ${response.code} ($channel): ${body.take(120)}"
                    )
                    if (response.code in 400..499) {
                        SyncConfig.markMessageSynced(appContext, externalKey)
                    }
                    return
                }

                SyncConfig.markMessageSynced(appContext, externalKey)
                val who = senderContact.ifBlank { senderName }.ifBlank { channel }
                SyncConfig.appendLog(appContext, "Synced $channel $direction ($who)")
            }
        } catch (e: Exception) {
            SyncConfig.appendLog(appContext, "Msg RPC error ($channel): ${e.message}")
        }
    }

    fun syncRecentSms(context: Context) {
        val appContext = context.applicationContext
        if (!SyncConfig.isLoggedIn(appContext)) return
        if (ContextCompat.checkSelfPermission(appContext, Manifest.permission.READ_SMS)
            != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }

        smsSyncLock.withLock {
            val now = System.currentTimeMillis()
            val sinceMs = (now - SMS_LOOKBACK_MS).coerceAtLeast(0L)
            val projection = arrayOf(
                Telephony.Sms._ID,
                Telephony.Sms.ADDRESS,
                Telephony.Sms.BODY,
                Telephony.Sms.DATE,
                Telephony.Sms.TYPE
            )
            val selection = "${Telephony.Sms.DATE} >= ? AND ${Telephony.Sms.TYPE} IN (?, ?)"
            val selectionArgs = arrayOf(
                sinceMs.toString(),
                Telephony.Sms.MESSAGE_TYPE_INBOX.toString(),
                Telephony.Sms.MESSAGE_TYPE_SENT.toString()
            )

            try {
                appContext.contentResolver.query(
                    Telephony.Sms.CONTENT_URI,
                    projection,
                    selection,
                    selectionArgs,
                    "${Telephony.Sms.DATE} DESC"
                )?.use { cursor ->
                    val idIdx = cursor.getColumnIndexOrThrow(Telephony.Sms._ID)
                    val addrIdx = cursor.getColumnIndexOrThrow(Telephony.Sms.ADDRESS)
                    val bodyIdx = cursor.getColumnIndexOrThrow(Telephony.Sms.BODY)
                    val dateIdx = cursor.getColumnIndexOrThrow(Telephony.Sms.DATE)
                    val typeIdx = cursor.getColumnIndexOrThrow(Telephony.Sms.TYPE)

                    var processed = 0
                    while (cursor.moveToNext() && processed < MAX_SMS_PER_SWEEP) {
                        processed++
                        val rowId = cursor.getLong(idIdx)
                        val address = cursor.getString(addrIdx)?.trim().orEmpty()
                        val body = cursor.getString(bodyIdx)?.trim().orEmpty()
                        val dateMs = cursor.getLong(dateIdx)
                        val type = cursor.getInt(typeIdx)

                        if (address.isBlank() && body.isBlank()) continue

                        val direction = if (type == Telephony.Sms.MESSAGE_TYPE_SENT) {
                            "outgoing"
                        } else {
                            "incoming"
                        }
                        val externalKey = "sms_${rowId}_${dateMs}"
                        if (SyncConfig.isMessageSynced(appContext, externalKey)) continue

                        syncMessage(
                            context = appContext,
                            channel = "sms",
                            direction = direction,
                            senderName = address,
                            senderContact = address,
                            subject = null,
                            messagePreview = body,
                            externalKey = externalKey,
                            occurredAtMs = dateMs
                        )
                    }
                }
            } catch (e: Exception) {
                SyncConfig.appendLog(appContext, "SMS sweep error: ${e.message}")
            }
        }
    }

    fun sendHeartbeat(
        context: Context,
        isLoggedIn: Boolean = SyncConfig.isLoggedIn(context),
        overrideHospitalCode: String? = null,
        overrideDeskLabel: String? = null,
        overrideEmail: String? = null
    ) {
        val appContext = context.applicationContext
        if (isLoggedIn && !SyncConfig.isLoggedIn(appContext)) return
        try {
            val bm = appContext.getSystemService(Context.BATTERY_SERVICE) as? android.os.BatteryManager
            val batteryPct = bm?.getIntProperty(android.os.BatteryManager.BATTERY_PROPERTY_CAPACITY)
                ?.takeIf { it in 0..100 }
            val notifGranted = androidx.core.app.NotificationManagerCompat
                .getEnabledListenerPackages(appContext)
                .contains(appContext.packageName)
            val smsGranted = ContextCompat.checkSelfPermission(
                appContext, Manifest.permission.READ_SMS
            ) == PackageManager.PERMISSION_GRANTED
            val callLogGranted = ContextCompat.checkSelfPermission(
                appContext, Manifest.permission.READ_CALL_LOG
            ) == PackageManager.PERMISSION_GRANTED
            val audioPerm = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.TIRAMISU) {
                Manifest.permission.READ_MEDIA_AUDIO
            } else {
                Manifest.permission.READ_EXTERNAL_STORAGE
            }
            val audioGranted = ContextCompat.checkSelfPermission(
                appContext, audioPerm
            ) == PackageManager.PERMISSION_GRANTED
            val appVersion = try {
                appContext.packageManager.getPackageInfo(appContext.packageName, 0).versionName ?: "1.6.3"
            } catch (_: Exception) {
                "1.6.3"
            }

            val payload = JSONObject().apply {
                put("p_device_id", SyncConfig.getDeviceId(appContext))
                put("p_hospital_code", overrideHospitalCode ?: SyncConfig.getHospitalCode(appContext))
                put("p_desk_label", overrideDeskLabel ?: SyncConfig.getDeskLabel(appContext))
                put("p_executive_email", overrideEmail ?: SyncConfig.getUserEmail(appContext))
                put("p_app_version", appVersion)
                if (batteryPct != null) put("p_battery_pct", batteryPct) else put("p_battery_pct", JSONObject.NULL)
                put("p_notification_access", notifGranted)
                put("p_sms_granted", smsGranted)
                put("p_call_log_granted", callLogGranted)
                put("p_audio_granted", audioGranted)
                put("p_is_logged_in", isLoggedIn)
            }

            val request = Request.Builder()
                .url(SyncConfig.RPC_SYNC_DEVICE_HEARTBEAT)
                .addHeader("apikey", SyncConfig.SUPABASE_ANON_KEY)
                .addHeader("Authorization", "Bearer ${SyncConfig.SUPABASE_ANON_KEY}")
                .addHeader("Content-Type", "application/json")
                .post(payload.toString().toRequestBody(jsonMediaType))
                .build()

            SyncConfig.httpClient.newCall(request).execute().use { /* fire-and-forget */ }
        } catch (_: Exception) {
            // Non-fatal heartbeat
        }
    }
}
