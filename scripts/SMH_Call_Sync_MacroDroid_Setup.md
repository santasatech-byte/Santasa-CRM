# SMH Universal Android Call Sync — MacroDroid Setup (1-Step-Per-Line)

Zero custom APK, zero Shizuku, works on Android 11–15 (Samsung, Xiaomi, Vivo, Oppo, Realme, OnePlus).

---

## 1. Prerequisites (3–4 Taps on Staff Phone)

1. Install **MacroDroid** from Google Play Store.
2. *(Oppo / Realme / OnePlus using Google Dialer only)*: Install official **ODialer** from Play Store and set as default dialer so recordings save to `/Music/Recordings/Call Recordings`.
3. Grant MacroDroid permissions: **Phone**, **Call Logs**, **All files access**, and **Battery = Unrestricted**.
4. Create **Global Variables** in MacroDroid (all `String`, initial value empty `""`, except `smh_last_duration` as `Integer` = `0`):
   - `smh_last_call_id` (String)
   - `smh_last_phone` (String)
   - `smh_last_direction` (String)
   - `smh_last_duration` (Integer)

### Supabase Credentials (SMH)
- **RPC URL:** `https://vdwpxcdpzhreonutitrc.supabase.co/rest/v1/rpc/sync_mobile_call`
- **Storage Upload URL:** `https://vdwpxcdpzhreonutitrc.supabase.co/storage/v1/object/santasa-recordings/SMH/{gv=smh_last_phone}_{system_time}_cid-{gv=smh_last_call_id}.m4a`
- **Headers (all requests):**
  - `apikey: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InZkd3B4Y2RwemhyZW9udXRpdHJjIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODY4MzkzMTEsImV4cCI6MjEwMjQxNTMxMX0.tAuwylQZ29cXXopfWiQlqFTaD1jE7kK6EV4un66jCJE`
  - `Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InZkd3B4Y2RwemhyZW9udXRpdHJjIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODY4MzkzMTEsImV4cCI6MjEwMjQxNTMxMX0.tAuwylQZ29cXXopfWiQlqFTaD1jE7kK6EV4un66jCJE`

---

## 2. Macro 1 — Phase 1: Call Connect (`SMH Call Connect`)

1. **Trigger:** `Call Active` (Any number)
2. **Trigger:** `Call Outgoing` (Any number)
3. **Action:** `Set Variable` → `smh_last_phone` = `{call_number}`
4. **Action:** `Text Manipulation` → `Replace All` on `{gv=smh_last_phone}`, Regex `[^0-9]`, Replace with `""` → save to `smh_last_phone`
5. **Action:** `If` → `Length of {gv=smh_last_phone} < 10` → `Exit Macro`
6. **Action:** `If` → `Trigger is Call Outgoing` → `Set Variable` `smh_last_direction` = `outbound` → `Else` → `Set Variable` `smh_last_direction` = `inbound`
7. **Action:** `HTTP Request` → Method `POST`, URL `https://vdwpxcdpzhreonutitrc.supabase.co/rest/v1/rpc/sync_mobile_call`, Content-Type `application/json`, Headers (`apikey` + `Authorization`), Save Response to local variable `rpc_resp`
   ```json
   {"p_phone":"{gv=smh_last_phone}","p_hospital_code":"SMH","p_direction":"{gv=smh_last_direction}","p_duration":0,"p_notes":"","p_status":"In Progress"}
   ```
8. **Action:** `JSON Parse` → Source `{lv=rpc_resp}`, Path `$.call_id` → save to `smh_last_call_id`

---

## 3. Macro 2 — Phase 2: Call End (`SMH Call End`)

1. **Trigger:** `Call Ended` (Any number)
2. **Action:** `Set Variable` → `smh_last_duration` = `{call_duration}`
3. **Action:** `If` → `Length of {gv=smh_last_phone} < 10` → `Set Variable` `smh_last_phone` = `{call_number}` → `Text Manipulation` strip `[^0-9]`
4. **Action:** `If` → `Length of {gv=smh_last_phone} < 10` → `Exit Macro`
5. **Action:** `HTTP Request` → Method `POST`, URL `https://vdwpxcdpzhreonutitrc.supabase.co/rest/v1/rpc/sync_mobile_call`, Content-Type `application/json`, Headers (`apikey` + `Authorization`)
   ```json
   {"p_phone":"{gv=smh_last_phone}","p_hospital_code":"SMH","p_direction":"{gv=smh_last_direction}","p_duration":{gv=smh_last_duration},"p_notes":"","p_call_id":"{gv=smh_last_call_id}"}
   ```
6. **Action:** `If` → `{gv=smh_last_duration} = 0` → `Set Variable` `smh_last_call_id` = `""` *(missed call has no recording)*

---

## 4. Macro 3 — Phase 3: Recording Upload (`SMH Recording Upload`)

1. **Trigger:** `File Operation` → `File Created / Added` on your OEM recording folder (see table below)
2. **Constraint:** `smh_last_call_id` != `""`
3. **Constraint:** `smh_last_duration` > `0`
4. **Action:** `Wait Before Next Action` → `3 seconds` *(ensures OEM dialer finishes flushing audio file)*
5. **Action:** `HTTP Request` → Method `POST`, URL `https://vdwpxcdpzhreonutitrc.supabase.co/storage/v1/object/santasa-recordings/SMH/{gv=smh_last_phone}_{system_time}_cid-{gv=smh_last_call_id}.m4a`, Body Type `File` (`{file_path}`), Content-Type `audio/mp4`, Headers (`apikey` + `Authorization`, **NO `x-upsert` header**)
6. **Action:** `Set Variable` → `smh_last_call_id` = `""`
7. **Action:** `Set Variable` → `smh_last_duration` = `0`

### OEM Call Recording Folder Paths
| Brand / Dialer | Folder Path |
|---|---|
| Samsung | `/Internal Storage/Recordings/Call` |
| Xiaomi / Redmi / POCO | `/Internal Storage/MIUI/sound_recorder/call_rec` |
| Vivo / iQOO | `/Internal Storage/Record/Call` |
| Oppo / Realme / OnePlus (ODialer) | `/Internal Storage/Music/Recordings/Call Recordings` |
