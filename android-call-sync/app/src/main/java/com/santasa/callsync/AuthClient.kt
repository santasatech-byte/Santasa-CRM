package com.santasa.callsync

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.util.Locale

object AuthClient {

    sealed class AuthResult {
        data class Success(
            val email: String,
            val fullName: String,
            val hospitalCode: String,
            val hospitalName: String,
            val role: String
        ) : AuthResult()

        data class Error(val message: String) : AuthResult()
    }

    fun login(email: String, password: String): AuthResult {
        val cleanEmail = email.trim()
        if (cleanEmail.isBlank() || password.isEmpty()) {
            return AuthResult.Error("Email and password are required")
        }

        return try {
            val authPayload = JSONObject().apply {
                put("email", cleanEmail)
                put("password", password)
            }
            val authReq = Request.Builder()
                .url(SyncConfig.AUTH_TOKEN_URL)
                .addHeader("apikey", SyncConfig.SUPABASE_ANON_KEY)
                .addHeader("Content-Type", "application/json")
                .post(authPayload.toString().toRequestBody("application/json; charset=utf-8".toMediaType()))
                .build()

            val accessToken: String
            val userId: String
            val resolvedEmail: String

            SyncConfig.httpClient.newCall(authReq).execute().use { resp ->
                val body = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) {
                    val errMsg = parseAuthError(body, "Sign in failed (HTTP ${resp.code})")
                    return AuthResult.Error(errMsg)
                }
                val json = JSONObject(body)
                accessToken = json.optString("access_token", "")
                val userObj = json.optJSONObject("user")
                userId = userObj?.optString("id", "").orEmpty()
                resolvedEmail = userObj?.optString("email", "")
                    ?.takeIf { it.isNotBlank() } ?: cleanEmail

                if (accessToken.isBlank() || userId.isBlank()) {
                    return AuthResult.Error("Invalid auth response from server")
                }
            }

            val encodedId = URLEncoder.encode(userId, "UTF-8")
            val profileUrl = "${SyncConfig.PROFILES_URL}?id=eq.$encodedId&select=hospital_code,hospital_name,role,full_name"
            val profileReq = Request.Builder()
                .url(profileUrl)
                .addHeader("apikey", SyncConfig.SUPABASE_ANON_KEY)
                .addHeader("Authorization", "Bearer $accessToken")
                .get()
                .build()

            SyncConfig.httpClient.newCall(profileReq).execute().use { resp ->
                val body = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) {
                    return AuthResult.Error("Profile lookup failed (HTTP ${resp.code})")
                }
                val arr = JSONArray(body)
                if (arr.length() == 0) {
                    return AuthResult.Error("Executive profile not found")
                }
                val profile = arr.getJSONObject(0)
                val role = profile.optString("role", "")
                    .trim()
                    .uppercase(Locale.US)
                    .ifBlank { "EXECUTIVE" }
                val rawCode = profile.optString("hospital_code", "")
                    .trim()
                    .uppercase(Locale.US)
                val hospitalCode = when {
                    rawCode.isNotBlank() -> rawCode
                    role == "SUPER_ADMIN" -> "SSM"
                    else -> return AuthResult.Error("No hospital assigned to this executive profile")
                }
                val hospitalName = profile.optString("hospital_name", "")
                    .trim()
                    .ifBlank { hospitalCode }
                val fullName = profile.optString("full_name", "").trim()

                AuthResult.Success(
                    email = resolvedEmail,
                    fullName = fullName,
                    hospitalCode = hospitalCode,
                    hospitalName = hospitalName,
                    role = role
                )
            }
        } catch (e: Exception) {
            AuthResult.Error(e.message ?: "Network error while signing in")
        }
    }

    private fun parseAuthError(body: String, fallback: String): String {
        if (body.isBlank()) return fallback
        return try {
            val json = JSONObject(body)
            json.optString("error_description")
                .ifBlank { json.optString("msg") }
                .ifBlank { json.optString("message") }
                .ifBlank { json.optString("error") }
                .ifBlank { fallback }
        } catch (_: Exception) {
            fallback
        }
    }
}
