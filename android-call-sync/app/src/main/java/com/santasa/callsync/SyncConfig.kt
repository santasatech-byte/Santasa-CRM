package com.santasa.callsync

import android.content.Context
import android.content.Intent
import android.provider.Settings
import okhttp3.OkHttpClient
import org.json.JSONArray
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.TimeUnit

object SyncConfig {
    const val SUPABASE_URL = "https://vdwpxcdpzhreonutitrc.supabase.co"
    const val SUPABASE_ANON_KEY =
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InZkd3B4Y2RwemhyZW9udXRpdHJjIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODY4MzkzMTEsImV4cCI6MjEwMjQxNTMxMX0.tAuwylQZ29cXXopfWiQlqFTaD1jE7kK6EV4un66jCJE"

    const val RPC_SYNC_MOBILE_CALL = "$SUPABASE_URL/rest/v1/rpc/sync_mobile_call"
    const val RPC_SYNC_DEVICE_MESSAGE = "$SUPABASE_URL/rest/v1/rpc/sync_device_message"
    const val RPC_SYNC_DEVICE_HEARTBEAT = "$SUPABASE_URL/rest/v1/rpc/sync_device_heartbeat"
    const val STORAGE_UPLOAD_BASE = "$SUPABASE_URL/storage/v1/object/santasa-recordings"
    const val AUTH_TOKEN_URL = "$SUPABASE_URL/auth/v1/token?grant_type=password"
    const val PROFILES_URL = "$SUPABASE_URL/rest/v1/profiles"

    const val ACTION_LOG_UPDATED = "com.santasa.callsync.LOG_UPDATED"
    const val ACTION_SERVICE_STATE_CHANGED = "com.santasa.callsync.SERVICE_STATE_CHANGED"

    private const val PREFS_NAME = "santasa_call_sync_prefs"
    private const val KEY_HOSPITAL_CODE = "hospital_code"
    private const val KEY_HOSPITAL_NAME = "hospital_name"
    private const val KEY_USER_EMAIL = "user_email"
    private const val KEY_FULL_NAME = "user_full_name"
    private const val KEY_USER_ROLE = "user_role"
    private const val KEY_IS_LOGGED_IN = "is_logged_in"
    private const val KEY_DESK_LABEL = "desk_label"
    private const val KEY_SERVICE_RUNNING = "service_running"
    private const val KEY_AUTO_SYNC_ENABLED = "auto_sync_enabled"
    private const val KEY_LAST_CALL_DATE = "last_synced_call_date"
    private const val KEY_SYNCED_CALL_KEYS = "synced_call_keys"
    private const val KEY_SYNCED_MSG_KEYS = "synced_msg_keys"
    private const val KEY_CLAIMED_MEDIA_IDS = "claimed_media_ids"
    private const val KEY_CLAIMED_CONTENT_HASHES = "claimed_content_hashes"
    private const val KEY_FALLBACK_DEVICE_ID = "fallback_device_id"
    private const val KEY_LOGS = "recent_logs"
    private const val MAX_LOG_LINES = 40
    private const val MAX_SYNCED_KEYS = 200
    private const val MAX_MSG_KEYS = 400
    private const val MAX_CLAIMED_MEDIA = 400
    private const val MAX_CLAIMED_HASHES = 400

    val httpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(60, TimeUnit.SECONDS)
            .callTimeout(120, TimeUnit.SECONDS)
            .build()
    }

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    val HOSPITAL_IDS: Map<String, String> = mapOf(
        "SSM" to "hosp-ssm-c13526e4",
        "SHH" to "hosp-shh-fd72cfcc",
        "SMH" to "hosp-smh-42546563",
        "EDC" to "hosp-edc-7a8b9c0d"
    )

    fun resolveHospitalId(code: String): String =
        HOSPITAL_IDS[code.uppercase(Locale.US)] ?: "hosp-ssm-c13526e4"

    fun getHospitalCode(context: Context): String =
        prefs(context).getString(KEY_HOSPITAL_CODE, "SSM") ?: "SSM"

    fun getHospitalId(context: Context): String =
        resolveHospitalId(getHospitalCode(context))

    fun setHospitalCode(context: Context, code: String) {
        if (isLoggedIn(context) && !isSuperAdmin(context)) {
            return
        }
        prefs(context).edit().putString(KEY_HOSPITAL_CODE, code).apply()
    }

    fun isLoggedIn(context: Context): Boolean {
        val p = prefs(context)
        return p.getBoolean(KEY_IS_LOGGED_IN, false) &&
            !p.getString(KEY_USER_EMAIL, null).isNullOrBlank() &&
            !p.getString(KEY_HOSPITAL_CODE, null).isNullOrBlank()
    }

    fun saveLoginSession(
        context: Context,
        email: String,
        fullName: String,
        hospitalCode: String,
        hospitalName: String,
        role: String
    ) {
        prefs(context).edit()
            .putBoolean(KEY_IS_LOGGED_IN, true)
            .putString(KEY_USER_EMAIL, email.trim())
            .putString(KEY_FULL_NAME, fullName.trim())
            .putString(KEY_HOSPITAL_CODE, hospitalCode.trim().uppercase(Locale.US))
            .putString(KEY_HOSPITAL_NAME, hospitalName.trim())
            .putString(KEY_USER_ROLE, role.trim().uppercase(Locale.US))
            .apply()
    }

    fun clearLoginSession(context: Context) {
        prefs(context).edit()
            .putBoolean(KEY_IS_LOGGED_IN, false)
            .putBoolean(KEY_AUTO_SYNC_ENABLED, false)
            .remove(KEY_USER_EMAIL)
            .remove(KEY_FULL_NAME)
            .remove(KEY_HOSPITAL_CODE)
            .remove(KEY_HOSPITAL_NAME)
            .remove(KEY_USER_ROLE)
            .apply()
    }

    fun getUserEmail(context: Context): String =
        prefs(context).getString(KEY_USER_EMAIL, "") ?: ""

    fun getFullName(context: Context): String =
        prefs(context).getString(KEY_FULL_NAME, "") ?: ""

    fun getHospitalName(context: Context): String =
        prefs(context).getString(KEY_HOSPITAL_NAME, "")?.ifBlank { getHospitalCode(context) }
            ?: getHospitalCode(context)

    fun getUserRole(context: Context): String =
        prefs(context).getString(KEY_USER_ROLE, "") ?: ""

    fun isSuperAdmin(context: Context): Boolean =
        getUserRole(context).equals("SUPER_ADMIN", ignoreCase = true)

    fun getDeskLabel(context: Context): String =
        prefs(context).getString(KEY_DESK_LABEL, "Front Desk")?.ifBlank { "Front Desk" } ?: "Front Desk"

    fun setDeskLabel(context: Context, label: String) {
        prefs(context).edit().putString(KEY_DESK_LABEL, label.trim()).apply()
    }

    fun isServiceRunning(context: Context): Boolean =
        prefs(context).getBoolean(KEY_SERVICE_RUNNING, false)

    fun setServiceRunning(context: Context, running: Boolean) {
        prefs(context).edit().putBoolean(KEY_SERVICE_RUNNING, running).apply()
        context.sendBroadcast(Intent(ACTION_SERVICE_STATE_CHANGED).setPackage(context.packageName))
    }

    fun isAutoSyncEnabled(context: Context): Boolean =
        prefs(context).getBoolean(KEY_AUTO_SYNC_ENABLED, false)

    fun setAutoSyncEnabled(context: Context, enabled: Boolean) {
        prefs(context).edit().putBoolean(KEY_AUTO_SYNC_ENABLED, enabled).apply()
    }

    fun getLastSyncedCallDate(context: Context): Long =
        prefs(context).getLong(KEY_LAST_CALL_DATE, 0L)

    fun setLastSyncedCallDate(context: Context, dateMs: Long) {
        prefs(context).edit().putLong(KEY_LAST_CALL_DATE, dateMs).apply()
    }

    fun getDeviceId(context: Context): String {
        val androidId = try {
            Settings.Secure.getString(context.contentResolver, Settings.Secure.ANDROID_ID)
        } catch (_: Exception) {
            null
        }
        if (!androidId.isNullOrBlank()) {
            return androidId.trim()
        }
        val p = prefs(context)
        val existing = p.getString(KEY_FALLBACK_DEVICE_ID, null)
        if (!existing.isNullOrBlank()) {
            return existing
        }
        val generated = UUID.randomUUID().toString()
        p.edit().putString(KEY_FALLBACK_DEVICE_ID, generated).apply()
        return generated
    }

    @Synchronized
    fun isCallSynced(context: Context, key: String): Boolean =
        isKeySynced(context, KEY_SYNCED_CALL_KEYS, key)

    @Synchronized
    fun markCallSynced(context: Context, key: String) =
        markKeySynced(context, KEY_SYNCED_CALL_KEYS, key, MAX_SYNCED_KEYS)

    @Synchronized
    fun isMessageSynced(context: Context, key: String): Boolean =
        isKeySynced(context, KEY_SYNCED_MSG_KEYS, key)

    @Synchronized
    fun markMessageSynced(context: Context, key: String) =
        markKeySynced(context, KEY_SYNCED_MSG_KEYS, key, MAX_MSG_KEYS)

    @Synchronized
    fun isMediaClaimedByOther(context: Context, mediaId: Long, callId: String): Boolean {
        val raw = prefs(context).getString(KEY_CLAIMED_MEDIA_IDS, null) ?: return false
        val prefix = "$mediaId:"
        return try {
            val arr = JSONArray(raw)
            for (i in 0 until arr.length()) {
                val entry = arr.optString(i)
                if (entry.startsWith(prefix)) {
                    return entry.substringAfter(':') != callId
                }
            }
            false
        } catch (_: Exception) {
            false
        }
    }

    @Synchronized
    fun markMediaClaimed(context: Context, mediaId: Long, callId: String) {
        if (mediaId <= 0L || callId.isBlank()) return
        markKeySynced(context, KEY_CLAIMED_MEDIA_IDS, "$mediaId:$callId", MAX_CLAIMED_MEDIA)
    }

    @Synchronized
    fun tryClaimMedia(context: Context, mediaId: Long, callId: String): Boolean {
        if (mediaId <= 0L || callId.isBlank()) return false
        return tryClaimPrefixedKey(
            context,
            KEY_CLAIMED_MEDIA_IDS,
            "$mediaId:",
            callId,
            MAX_CLAIMED_MEDIA
        )
    }

    @Synchronized
    fun releaseMediaClaim(context: Context, mediaId: Long, callId: String) {
        if (mediaId <= 0L || callId.isBlank()) return
        removeKeySynced(context, KEY_CLAIMED_MEDIA_IDS, "$mediaId:$callId")
    }

    @Synchronized
    fun isContentHashClaimedByOther(context: Context, hashHex: String, callId: String): Boolean {
        if (hashHex.isBlank()) return false
        val normalized = hashHex.lowercase(Locale.US)
        val raw = prefs(context).getString(KEY_CLAIMED_CONTENT_HASHES, null) ?: return false
        val prefix = "$normalized:"
        return try {
            val arr = JSONArray(raw)
            for (i in 0 until arr.length()) {
                val entry = arr.optString(i)
                if (entry.startsWith(prefix)) {
                    return entry.substringAfter(':') != callId
                }
            }
            false
        } catch (_: Exception) {
            false
        }
    }

    @Synchronized
    fun markContentHashClaimed(context: Context, hashHex: String, callId: String) {
        if (hashHex.isBlank() || callId.isBlank()) return
        val normalized = hashHex.lowercase(Locale.US)
        markKeySynced(context, KEY_CLAIMED_CONTENT_HASHES, "$normalized:$callId", MAX_CLAIMED_HASHES)
    }

    @Synchronized
    fun tryClaimContentHash(context: Context, hashHex: String, callId: String): Boolean {
        if (hashHex.isBlank() || callId.isBlank()) return false
        val normalized = hashHex.lowercase(Locale.US)
        return tryClaimPrefixedKey(
            context,
            KEY_CLAIMED_CONTENT_HASHES,
            "$normalized:",
            callId,
            MAX_CLAIMED_HASHES
        )
    }

    @Synchronized
    fun releaseContentHashClaim(context: Context, hashHex: String, callId: String) {
        if (hashHex.isBlank() || callId.isBlank()) return
        val normalized = hashHex.lowercase(Locale.US)
        removeKeySynced(context, KEY_CLAIMED_CONTENT_HASHES, "$normalized:$callId")
    }

    private fun tryClaimPrefixedKey(
        context: Context,
        prefsKey: String,
        prefix: String,
        owner: String,
        maxKeys: Int
    ): Boolean {
        val targetEntry = "$prefix$owner"
        val list = mutableListOf<String>()
        val raw = prefs(context).getString(prefsKey, null)
        if (!raw.isNullOrBlank()) {
            try {
                val arr = JSONArray(raw)
                for (i in 0 until arr.length()) {
                    val item = arr.optString(i)
                    if (item.isBlank()) continue
                    if (item.startsWith(prefix)) {
                        val existingOwner = item.substringAfter(':')
                        if (existingOwner != owner) {
                            return false
                        }
                        continue
                    }
                    list.add(item)
                }
            } catch (_: Exception) {
                // Ignore malformed cache and rebuild
            }
        }
        list.add(targetEntry)
        val trimmed = if (list.size > maxKeys) list.takeLast(maxKeys) else list
        val out = JSONArray()
        trimmed.forEach { out.put(it) }
        prefs(context).edit().putString(prefsKey, out.toString()).commit()
        return true
    }

    private fun removeKeySynced(context: Context, prefsKey: String, key: String) {
        val raw = prefs(context).getString(prefsKey, null) ?: return
        val list = mutableListOf<String>()
        var changed = false
        try {
            val arr = JSONArray(raw)
            for (i in 0 until arr.length()) {
                val item = arr.optString(i)
                if (item == key) {
                    changed = true
                } else if (item.isNotBlank()) {
                    list.add(item)
                }
            }
        } catch (_: Exception) {
            return
        }
        if (!changed) return
        val out = JSONArray()
        list.forEach { out.put(it) }
        prefs(context).edit().putString(prefsKey, out.toString()).commit()
    }

    private fun isKeySynced(context: Context, prefsKey: String, key: String): Boolean {
        val raw = prefs(context).getString(prefsKey, null) ?: return false
        return try {
            val arr = JSONArray(raw)
            for (i in 0 until arr.length()) {
                if (arr.optString(i) == key) return true
            }
            false
        } catch (_: Exception) {
            false
        }
    }

    private fun markKeySynced(context: Context, prefsKey: String, key: String, maxKeys: Int) {
        val list = mutableListOf<String>()
        val raw = prefs(context).getString(prefsKey, null)
        if (!raw.isNullOrBlank()) {
            try {
                val arr = JSONArray(raw)
                for (i in 0 until arr.length()) {
                    val item = arr.optString(i)
                    if (item.isNotBlank() && item != key) {
                        list.add(item)
                    }
                }
            } catch (_: Exception) {
                // Ignore malformed cache and rebuild
            }
        }
        list.add(key)
        val trimmed = if (list.size > maxKeys) list.takeLast(maxKeys) else list
        val out = JSONArray()
        trimmed.forEach { out.put(it) }
        prefs(context).edit().putString(prefsKey, out.toString()).apply()
    }

    @Synchronized
    fun appendLog(context: Context, message: String) {
        val ts = SimpleDateFormat("HH:mm:ss", Locale.US).format(Date())
        val line = "[$ts] $message"
        val existing = getLogsRaw(context)
            .split('\n')
            .filter { it.isNotBlank() }
        val updated = (listOf(line) + existing).take(MAX_LOG_LINES).joinToString("\n")
        prefs(context).edit().putString(KEY_LOGS, updated).apply()
        context.sendBroadcast(Intent(ACTION_LOG_UPDATED).setPackage(context.packageName))
    }

    fun getLogsRaw(context: Context): String =
        prefs(context).getString(KEY_LOGS, "") ?: ""

    @Synchronized
    fun clearLogs(context: Context) {
        prefs(context).edit().remove(KEY_LOGS).apply()
        context.sendBroadcast(Intent(ACTION_LOG_UPDATED).setPackage(context.packageName))
    }
}
