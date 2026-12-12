package com.santasa.callsync

import android.content.Context
import android.content.Intent
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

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
    private const val KEY_LAST_CALL_DATE = "last_synced_call_date"
    private const val KEY_LOGS = "recent_logs"
    private const val MAX_LOG_LINES = 40

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun getHospitalCode(context: Context): String =
        prefs(context).getString(KEY_HOSPITAL_CODE, "SSM") ?: "SSM"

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

    fun getLastSyncedCallDate(context: Context): Long =
        prefs(context).getLong(KEY_LAST_CALL_DATE, 0L)

    fun setLastSyncedCallDate(context: Context, dateMs: Long) {
        prefs(context).edit().putLong(KEY_LAST_CALL_DATE, dateMs).apply()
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
