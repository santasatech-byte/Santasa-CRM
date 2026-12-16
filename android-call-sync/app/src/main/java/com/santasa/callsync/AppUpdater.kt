package com.santasa.callsync

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

object AppUpdater {
    private const val VERSION_JSON_URL =
        "https://github.com/santasatech-byte/Santasa-CRM/releases/download/latest/version.json"
    private const val DEFAULT_APK_URL =
        "https://github.com/santasatech-byte/Santasa-CRM/releases/download/latest/TechpGCallSync.apk"

    private val executor = Executors.newSingleThreadExecutor()

    fun checkForUpdate(activity: Activity, silentOnUpToDate: Boolean) {
        val appContext = activity.applicationContext
        executor.execute {
            try {
                val req = Request.Builder().url(VERSION_JSON_URL).get().build()
                val bodyStr = SyncConfig.httpClient.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) {
                        if (!silentOnUpToDate) {
                            activity.runOnUiThread {
                                Toast.makeText(activity, "Could not check update (${resp.code})", Toast.LENGTH_SHORT).show()
                            }
                        }
                        return@execute
                    }
                    resp.body?.string().orEmpty()
                }

                val json = JSONObject(bodyStr)
                val remoteCode = json.optLong("versionCode", 0L)
                val remoteName = json.optString("versionName", "latest")
                val apkUrl = json.optString("apkUrl", DEFAULT_APK_URL).ifBlank { DEFAULT_APK_URL }

                val pkgInfo = appContext.packageManager.getPackageInfo(appContext.packageName, 0)
                val localCode = PackageInfoCompat.getLongVersionCode(pkgInfo)

                activity.runOnUiThread {
                    if (activity.isFinishing || activity.isDestroyed) return@runOnUiThread
                    if (remoteCode > localCode) {
                        AlertDialog.Builder(activity)
                            .setTitle("Update Available (v$remoteName)")
                            .setMessage("A newer version of TechpGCallSync is ready. Tap Update Now to download and install over the current app (your login stays saved).")
                            .setPositiveButton("Update Now") { _, _ ->
                                startDownloadAndInstall(activity, apkUrl, remoteName)
                            }
                            .setNegativeButton("Later", null)
                            .show()
                    } else if (!silentOnUpToDate) {
                        Toast.makeText(activity, "TechpGCallSync is up to date (v${pkgInfo.versionName})", Toast.LENGTH_SHORT).show()
                    }
                }
            } catch (e: Exception) {
                if (!silentOnUpToDate) {
                    activity.runOnUiThread {
                        Toast.makeText(activity, "Update check failed: ${e.message}", Toast.LENGTH_SHORT).show()
                    }
                }
            }
        }
    }

    private fun startDownloadAndInstall(activity: Activity, apkUrl: String, versionName: String) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !activity.packageManager.canRequestPackageInstalls()
        ) {
            Toast.makeText(
                activity,
                "Allow 'Install unknown apps' for TechpGCallSync, then tap Check for App Update again.",
                Toast.LENGTH_LONG
            ).show()
            val intent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${activity.packageName}")
            )
            activity.startActivity(intent)
            return
        }

        val progress = AlertDialog.Builder(activity)
            .setTitle("Downloading v$versionName...")
            .setMessage("Downloading TechpGCallSync.apk, please wait...")
            .setCancelable(false)
            .create()
        progress.show()

        executor.execute {
            try {
                val updatesDir = File(activity.cacheDir, "updates").apply { mkdirs() }
                val apkFile = File(updatesDir, "TechpGCallSync.apk")
                val req = Request.Builder().url(apkUrl).get().build()
                SyncConfig.httpClient.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) {
                        throw IllegalStateException("HTTP ${resp.code}")
                    }
                    val body = resp.body ?: throw IllegalStateException("Empty APK response")
                    body.byteStream().use { input ->
                        apkFile.outputStream().use { output ->
                            input.copyTo(output)
                        }
                    }
                }

                val apkUri = FileProvider.getUriForFile(
                    activity,
                    "${activity.packageName}.fileprovider",
                    apkFile
                )
                val installIntent = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(apkUri, "application/vnd.android.package-archive")
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }

                activity.runOnUiThread {
                    if (progress.isShowing) progress.dismiss()
                    activity.startActivity(installIntent)
                }
            } catch (e: Exception) {
                activity.runOnUiThread {
                    if (progress.isShowing) progress.dismiss()
                    Toast.makeText(activity, "Download failed: ${e.message}", Toast.LENGTH_LONG).show()
                }
            }
        }
    }
}
