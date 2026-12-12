package com.santasa.callsync

import android.content.Context
import android.content.Intent
import okhttp3.OkHttpClient
import org.json.JSONArray
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.TimeUnit

object SyncConfig {
    const val SUPABASE_URL = "https://vdwpxcdpzhreonutitrc.supabase.co"
    const val SUPABASE_ANON_KEY =
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InZkd3B4Y2RwemhyZW9udXRpdHJjIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODY4MzkzMTEsImV4cCI6MjEwMjQxNTMxMX0.tAuwylQZ29cXXopfWiQlqFTaD1jE7kK6EV4un66jCJE"

    const val RPC_SYNC_MOBILE_CALL = "$SUPABASE_URL/rest/v1/rpc/sync_mobile_call"
    const val STORAGE_UPLOAD_BASE = "$SUPABASE_URL/storage/v1/object/santasa-recordings"

    const val ACTION_LOG_UPDATED = "com.santasa.callsync.LOG_UPDATED"
    const val ACTION_SERVICE_STATE_CHANGED = "com.santasa.callsync.SERVICE_STATE_CHANGED"

    private const val PREFS_NAME = "santasa_call_sync_prefs"
    private const val KEY_HOSPITAL_CODE = "hospital_code"
    private const val KEY_DESK_LABEL = "desk_label"
    private const val KEY_SERVICE_RUNNING = "service_running"
    private const val KEY_AUTO_SYNC_ENABLED = "auto_sync_enabled"
    private const val KEY_LAST_CALL_DATE = "last_synced_call_date"
    private const val KEY_SYNCED_CALL_KEYS = "synced_call_keys"
    private const val KEY_LOGS = "recent_logs"
    private const val MAX_LOG_LINES = 40
    private const val MAX_SYNCED_KEYS = 200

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
        prefs(context).edit().putString(KEY_HOSPITAL_CODE, code).apply()
    }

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

    @Synchronized
    fun isCallSynced(context: Context, key: String): Boolean {
        val raw = prefs(context).getString(KEY_SYNCED_CALL_KEYS, null) ?: return false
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

    @Synchronized
    fun markCallSynced(context: Context, key: String) {
        val list = mutableListOf<String>()
        val raw = prefs(context).getString(KEY_SYNCED_CALL_KEYS, null)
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
        val trimmed = if (list.size > MAX_SYNCED_KEYS) list.takeLast(MAX_SYNCED_KEYS) else list
        val out = JSONArray()
        trimmed.forEach { out.put(it) }
        prefs(context).edit().putString(KEY_SYNCED_CALL_KEYS, out.toString()).apply()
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
