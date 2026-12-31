// ============================================================================
// Santasa CRM — Admin Complaints & Auto-Diagnostics Module
// Pure, read-only analyzer over `device_heartbeats` & `calls` rows.
// Exports:
//   - computeAdminComplaints({ heartbeats, calls, scope, search })
//   - getResolvedComplaintsMap()
//   - countActiveComplaints(complaints)
//   - renderComplaintsPanel({ complaints, activeFilter })
//   - bindComplaintsEvents(bodyEl, { complaints, onFilterChange, onOpenCalls, onToast, onResolutionChange })
// ============================================================================

const TARGET_APK_VERSION = "1.6.6";
const OFFLINE_WARN_MS = 45 * 60 * 1000;
const OFFLINE_CRIT_MS = 24 * 60 * 60 * 1000;
const RECORDING_LOOKBACK_MS = 48 * 60 * 60 * 1000;
const DUPLICATE_LOOKBACK_MS = 72 * 60 * 60 * 1000;
const RESOLVED_STORAGE_KEY = "sar_resolved_complaints_v1";

const HOSPITAL_META = {
  SSM: { code: "SSM", name: "SSM Multi Speciality, Hassan", color: "#0891b2" },
  SHH: { code: "SHH", name: "Santasa IVF, Hassan", color: "#0d9488" },
  SMH: { code: "SMH", name: "Santasa IVF, Mysore", color: "#6366f1" },
  EDC: { code: "EDC", name: "Expert Diagnostic Center", color: "#d97706" },
};

function escapeHtml(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeHospitalCode(row) {
  const code = String(row?.hospital_code || "").toUpperCase().trim();
  if (HOSPITAL_META[code]) return code;

  const hid = String(row?.hospital_id || "").toLowerCase();
  if (hid.includes("shh")) return "SHH";
  if (hid.includes("smh")) return "SMH";
  if (hid.includes("edc")) return "EDC";
  if (hid.includes("ssm")) return "SSM";
  return code || "UNKNOWN";
}

function shortDeviceId(deviceId) {
  const id = String(deviceId || "").trim();
  if (!id) return "no-id";
  return id.length > 10 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

function parseTimestamp(value) {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function formatAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "unknown";
  const mins = Math.floor(ms / 60000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h ${mins % 60}m ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ${hrs % 24}h ago`;
}

function formatDetectedDateTime(value) {
  if (!value || value === "Never connected") return "Never connected";
  const ms = parseTimestamp(value);
  if (ms === null) return String(value);
  try {
    return new Intl.DateTimeFormat("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleString("en-IN");
  }
}

export function getResolvedComplaintsMap() {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(RESOLVED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveResolvedComplaintsMap(map) {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(RESOLVED_STORAGE_KEY, JSON.stringify(map || {}));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function countActiveComplaints(complaints = []) {
  const list = Array.isArray(complaints) ? complaints : [];
  const resolved = getResolvedComplaintsMap();
  return list.filter((c) => c && !resolved[c.id]).length;
}

function parseSemverParts(version) {
  const cleaned = String(version || "")
    .trim()
    .replace(/^v/i, "")
    .split(/[-+\s]/)[0];
  if (!cleaned || !/^\d+(\.\d+)*$/.test(cleaned)) return null;
  return cleaned.split(".").map((n) => parseInt(n, 10));
}

function isVersionOlderThan(current, target) {
  const a = parseSemverParts(current);
  const b = parseSemverParts(target);
  if (!a || !b) return false;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] || 0;
    const bv = b[i] || 0;
    if (av < bv) return true;
    if (av > bv) return false;
  }
  return false;
}

function buildCopyText({ severity, hospitalCode, deskLabel, deviceId, appVersion, title, why, fix, evidence }) {
  const sevTag = severity === "critical" ? "CRITICAL" : "WARNING";
  const header = `*[${sevTag}] ${hospitalCode} — ${deskLabel || "Hospital Phone"}*`;
  const metaParts = [];
  if (deviceId) metaParts.push(`Device: ${shortDeviceId(deviceId)}`);
  if (appVersion) metaParts.push(`APK: v${String(appVersion).replace(/^v/i, "")}`);
  const lines = [header, `Issue: ${title}`];
  if (metaParts.length) lines.push(metaParts.join(" • "));
  lines.push(`*Why:* ${why}`);
  lines.push(`*Fix:* ${fix}`);
  if (evidence) lines.push(`*Evidence:* ${evidence}`);
  return lines.join("\n");
}

function makeComplaint(data) {
  const severity = data.severity === "critical" ? "critical" : "warn";
  const hospitalCode = data.hospitalCode || "UNKNOWN";
  const deskLabel = data.deskLabel || `${hospitalCode} Phone`;
  const deviceId = data.deviceId ? String(data.deviceId) : "";
  const executiveEmail = data.executiveEmail ? String(data.executiveEmail) : "";
  const appVersion = data.appVersion ? String(data.appVersion) : "";
  const hasDetectedAt = data.detectedAt !== null && data.detectedAt !== undefined && String(data.detectedAt).trim() !== "";
  const detectedAt = hasDetectedAt ? String(data.detectedAt) : null;
  const detectedLabel = data.detectedLabel || (detectedAt ? formatDetectedDateTime(detectedAt) : "Never connected");
  const item = {
    id: data.id,
    severity,
    hospitalCode,
    deskLabel,
    deviceId,
    executiveEmail,
    appVersion,
    category: data.category,
    title: data.title,
    why: data.why,
    fix: data.fix,
    evidence: data.evidence || "",
    detectedAt,
    detectedLabel,
  };
  item.copyText = buildCopyText(item);
  return item;
}

function isMissingRecording(call) {
  const url = call?.recording_url;
  const hasUrl = url !== null && url !== undefined && String(url).trim() !== "";
  if (hasUrl) return false;
  const status = call?.recording_status;
  if (status === null || status === undefined) return true;
  const norm = String(status).trim().toUpperCase();
  return norm === "" || norm === "PENDING" || norm === "NONE";
}

function computeHospitalCallStats(calls, nowMs) {
  const stats = new Map();
  const get = (code) => {
    if (!stats.has(code)) {
      stats.set(code, {
        connected48h: 0,
        missing48h: 0,
        missingSamples: [],
        latestMissingTs: null,
        latestMissingAt: null,
        dupes72h: 0,
        dupeSamples: [],
        latestDupeTs: null,
        latestDupeAt: null,
      });
    }
    return stats.get(code);
  };

  for (const call of Array.isArray(calls) ? calls : []) {
    const code = normalizeHospitalCode(call);
    const rawTs = call?.started_at || call?.created_at;
    const ts = parseTimestamp(call?.started_at) ?? parseTimestamp(call?.created_at);
    if (ts === null) continue;
    const ageMs = nowMs - ts;
    if (ageMs < -60 * 60 * 1000) continue; // ignore far-future skewed timestamps

    const bucket = get(code);
    const duration = Number(call?.duration ?? 0);
    const status = String(call?.recording_status || "").trim().toUpperCase();

    if (ageMs <= RECORDING_LOOKBACK_MS && Number.isFinite(duration) && duration >= 10) {
      bucket.connected48h += 1;
      if (isMissingRecording(call)) {
        bucket.missing48h += 1;
        if (bucket.latestMissingTs === null || ts > bucket.latestMissingTs) {
          bucket.latestMissingTs = ts;
          bucket.latestMissingAt = rawTs || new Date(ts).toISOString();
        }
        if (bucket.missingSamples.length < 3 && call?.phone_number) {
          bucket.missingSamples.push(String(call.phone_number).trim());
        }
      }
    }

    if (ageMs <= DUPLICATE_LOOKBACK_MS && status === "DUPLICATE_CLEARED") {
      bucket.dupes72h += 1;
      if (bucket.latestDupeTs === null || ts > bucket.latestDupeTs) {
        bucket.latestDupeTs = ts;
        bucket.latestDupeAt = rawTs || new Date(ts).toISOString();
      }
      if (bucket.dupeSamples.length < 3 && call?.phone_number) {
        bucket.dupeSamples.push(String(call.phone_number).trim());
      }
    }
  }

  return stats;
}

/**
 * Compute prioritized admin complaints from real `device_heartbeats` & `calls` rows.
 */
export function computeAdminComplaints({ heartbeats = [], calls = [], scope = "ALL", search = "" } = {}) {
  const nowMs = Date.now();
  const callStats = computeHospitalCallStats(calls, nowMs);
  const complaints = [];

  const scopeUpper = String(scope || "ALL").toUpperCase().trim() || "ALL";
  const query = String(search || "").toLowerCase().trim();

  // ── 1. Device-level checks from `device_heartbeats` ─────────────────────────
  const seenDeviceKeys = new Set();
  for (const hb of Array.isArray(heartbeats) ? heartbeats : []) {
    if (!hb || typeof hb !== "object") continue;
    const hospitalCode = normalizeHospitalCode(hb);
    const deviceId = String(hb.device_id || "").trim();
    const deskLabel = String(hb.desk_label || "").trim() || `${hospitalCode} Phone`;
    const executiveEmail = String(hb.executive_email || "").trim();
    const appVersion = String(hb.app_version || "").trim();
    const keyBase = `${hospitalCode}:${deviceId || deskLabel}`;
    if (seenDeviceKeys.has(keyBase)) continue;
    seenDeviceKeys.add(keyBase);

    const hStats = callStats.get(hospitalCode);
    const hospitalMissingRecs = Boolean(hStats && hStats.missing48h >= 2);
    const hbDetectedAt = hb.last_seen_at || new Date(nowMs).toISOString();

    // Offline phone check
    const lastSeenMs = parseTimestamp(hb.last_seen_at);
    if (lastSeenMs === null) {
      complaints.push(makeComplaint({
        id: `offline:${keyBase}`,
        severity: "critical",
        hospitalCode,
        deskLabel,
        deviceId,
        executiveEmail,
        appVersion,
        category: "offline",
        title: "Phone has never synced (no heartbeat)",
        why: "No heartbeat timestamp received yet. Calls and recordings from this phone will not reach the CRM.",
        fix: "Open TechpGCallSync on this phone → confirm internet is on → tap 'Sync Now' → disable Battery Optimization for TechpGCallSync.",
        evidence: "last_seen_at: missing",
        detectedAt: null,
        detectedLabel: "Never connected",
      }));
    } else {
      const ageMs = nowMs - lastSeenMs;
      if (ageMs > OFFLINE_CRIT_MS) {
        complaints.push(makeComplaint({
          id: `offline:${keyBase}`,
          severity: "critical",
          hospitalCode,
          deskLabel,
          deviceId,
          executiveEmail,
          appVersion,
          category: "offline",
          title: `Phone offline for ${formatAge(ageMs).replace(" ago", "")}`,
          why: "Background sync stopped for over 24 hours (phone switched off, no internet, force-stopped, or killed by Android battery saver).",
          fix: "Wake the phone → verify Wi-Fi/mobile data → open TechpGCallSync → tap 'Sync Now' → Settings > Apps > TechpGCallSync > Battery > Unrestricted.",
          evidence: `Last seen ${formatAge(ageMs)} (${hb.last_seen_at})`,
          detectedAt: hb.last_seen_at,
        }));
      } else if (ageMs > OFFLINE_WARN_MS) {
        complaints.push(makeComplaint({
          id: `offline:${keyBase}`,
          severity: "warn",
          hospitalCode,
          deskLabel,
          deviceId,
          executiveEmail,
          appVersion,
          category: "offline",
          title: `Phone heartbeat delayed (${formatAge(ageMs).replace(" ago", "")})`,
          why: "No heartbeat in the last 45 minutes. Calls may sync late if battery optimization or weak network pauses the worker.",
          fix: "Check Wi-Fi/mobile data on the phone, open TechpGCallSync once to resume sync, and keep Battery set to Unrestricted.",
          evidence: `Last seen ${formatAge(ageMs)} (${hb.last_seen_at})`,
          detectedAt: hb.last_seen_at,
        }));
      }
    }

    // Logged out check
    if (hb.is_logged_in === false) {
      complaints.push(makeComplaint({
        id: `auth:${keyBase}`,
        severity: "critical",
        hospitalCode,
        deskLabel,
        deviceId,
        executiveEmail,
        appVersion,
        category: "auth",
        title: "App is logged out",
        why: "TechpGCallSync has no active login session, so new calls and recordings are blocked from uploading.",
        fix: `Open TechpGCallSync → sign in with the ${hospitalCode} executive CRM account${executiveEmail ? ` (${executiveEmail})` : ""} → tap 'Sync Now'.`,
        evidence: "is_logged_in: false",
        detectedAt: hbDetectedAt,
      }));
    }

    // Missing permissions checks (exact Android settings path)
    if (hb.call_log_granted === false) {
      complaints.push(makeComplaint({
        id: `perm-calllog:${keyBase}`,
        severity: "critical",
        hospitalCode,
        deskLabel,
        deviceId,
        executiveEmail,
        appVersion,
        category: "permissions",
        title: "Call Log permission revoked",
        why: "Without Call Log access, the app cannot detect incoming/outgoing/missed calls or call durations.",
        fix: "Android Settings > Apps > TechpGCallSync > Permissions > Call logs > Allow. Then reopen the app and tap 'Sync Now'.",
        evidence: "call_log_granted: false",
        detectedAt: hbDetectedAt,
      }));
    }

    if (hb.audio_granted === false) {
      complaints.push(makeComplaint({
        id: `perm-audio:${keyBase}`,
        severity: "critical",
        hospitalCode,
        deskLabel,
        deviceId,
        executiveEmail,
        appVersion,
        category: "permissions",
        title: "Audio / Files permission revoked",
        why: "Without Audio/Storage access, call recording files cannot be read or uploaded to the CRM.",
        fix: "Android Settings > Apps > TechpGCallSync > Permissions > Music and audio (or Files & media) > Allow. Reopen app and tap 'Sync Now'.",
        evidence: "audio_granted: false",
        detectedAt: hbDetectedAt,
      }));
    }

    if (hb.notification_access === false) {
      complaints.push(makeComplaint({
        id: `perm-notif:${keyBase}`,
        severity: "warn",
        hospitalCode,
        deskLabel,
        deviceId,
        executiveEmail,
        appVersion,
        category: "permissions",
        title: "Notification access is off",
        why: "Notification listener helps detect live WhatsApp/call events and keeps sync alerts visible.",
        fix: "Android Settings > Apps > Special app access > Device & app notifications (Notification access) > TechpGCallSync > Allow.",
        evidence: "notification_access: false",
        detectedAt: hbDetectedAt,
      }));
    }

    if (hb.sms_granted === false) {
      complaints.push(makeComplaint({
        id: `perm-sms:${keyBase}`,
        severity: "warn",
        hospitalCode,
        deskLabel,
        deviceId,
        executiveEmail,
        appVersion,
        category: "permissions",
        title: "SMS permission is off",
        why: "SMS sync is paused for this phone; patient text updates will not appear in Phone Tracker.",
        fix: "Android Settings > Apps > TechpGCallSync > Permissions > SMS > Allow.",
        evidence: "sms_granted: false",
        detectedAt: hbDetectedAt,
      }));
    }

    // Outdated APK check (< 1.6.6)
    if (appVersion && isVersionOlderThan(appVersion, TARGET_APK_VERSION)) {
      const sev = hospitalMissingRecs ? "critical" : "warn";
      complaints.push(makeComplaint({
        id: `version:${keyBase}`,
        severity: sev,
        hospitalCode,
        deskLabel,
        deviceId,
        executiveEmail,
        appVersion,
        category: "version",
        title: `Outdated APK (v${appVersion.replace(/^v/i, "")} → v${TARGET_APK_VERSION})`,
        why: "Older APKs are missing atomic upload deduplication and the automatic 72h recording backfill worker.",
        fix: `Install TechpGCallSync v${TARGET_APK_VERSION} APK over the existing app (do not uninstall to keep login) → open once → tap 'Sync Now'.`,
        evidence: `Installed v${appVersion.replace(/^v/i, "")}; required ≥ v${TARGET_APK_VERSION}${hospitalMissingRecs ? ` • ${hStats.missing48h} missing recs in 48h` : ""}`,
        detectedAt: hbDetectedAt,
      }));
    }

    // Low battery check (<= 15%)
    const batteryVal = hb.battery_pct;
    if (batteryVal !== null && batteryVal !== undefined && batteryVal !== "" && Number.isFinite(Number(batteryVal))) {
      const pct = Number(batteryVal);
      if (pct <= 15) {
        complaints.push(makeComplaint({
          id: `battery:${keyBase}`,
          severity: "warn",
          hospitalCode,
          deskLabel,
          deviceId,
          executiveEmail,
          appVersion,
          category: "battery",
          title: `Low battery (${pct}%)`,
          why: "Low battery triggers Android Battery Saver, which halts background call and recording uploads.",
          fix: "Plug the phone into a charger now and turn off Battery Saver so sync continues uninterrupted.",
          evidence: `battery_pct: ${pct}%`,
          detectedAt: hbDetectedAt,
        }));
      }
    }
  }

  // ── 2. Hospital-level recording checks from `calls` ─────────────────────────
  for (const [hospitalCode, st] of callStats.entries()) {
    if (st.missing48h >= 2) {
      const pct = st.connected48h > 0 ? Math.round((st.missing48h / st.connected48h) * 100) : 100;
      const isCrit = st.missing48h >= 5 || pct > 40;
      const sampleStr = st.missingSamples.length ? ` • e.g. ${st.missingSamples.join(", ")}` : "";
      complaints.push(makeComplaint({
        id: `rec-missing:${hospitalCode}`,
        severity: isCrit ? "critical" : "warn",
        hospitalCode,
        deskLabel: `${hospitalCode} Recordings`,
        deviceId: "",
        executiveEmail: "",
        appVersion: "",
        category: "recordings",
        title: `Recordings NOT uploading (${st.missing48h} of ${st.connected48h} calls in 48h)`,
        why: "Connected calls (≥10s) arrived without recording files — usually OEM call recording is turned off, Audio permission was revoked, or an older APK is installed.",
        fix: `1. Phone Dialer > Settings > Call Recording > verify Auto-record ALL calls is ON.\n2. Settings > Apps > TechpGCallSync > Permissions > Music & audio (Files & media) > Allow.\n3. Confirm TechpGCallSync v${TARGET_APK_VERSION} is installed and tap 'Sync Now' to run 72h backfill.`,
        evidence: `${st.missing48h}/${st.connected48h} connected calls ≥10s missing recording (${pct}%) in last 48h${sampleStr}`,
        detectedAt: st.latestMissingAt,
      }));
    }

    if (st.dupes72h > 0) {
      const sampleStr = st.dupeSamples.length ? ` • e.g. ${st.dupeSamples.join(", ")}` : "";
      complaints.push(makeComplaint({
        id: `rec-dupe:${hospitalCode}`,
        severity: "warn",
        hospitalCode,
        deskLabel: `${hospitalCode} Recordings`,
        deviceId: "",
        executiveEmail: "",
        appVersion: "",
        category: "duplicates",
        title: `${st.dupes72h} duplicate recording${st.dupes72h === 1 ? "" : "s"} cleared in 72h`,
        why: "An older APK uploaded the same recording file twice; the database trigger guard automatically cleared the duplicate entry.",
        fix: `Update all ${hospitalCode} phones to TechpGCallSync v${TARGET_APK_VERSION} so atomic WorkManager deduplication prevents repeat uploads.`,
        evidence: `${st.dupes72h} call row${st.dupes72h === 1 ? "" : "s"} marked DUPLICATE_CLEARED in last 72h${sampleStr}`,
        detectedAt: st.latestDupeAt,
      }));
    }
  }

  // ── 3. Scope & search filtering ─────────────────────────────────────────────
  const filtered = complaints.filter((c) => {
    if (scopeUpper !== "ALL" && c.hospitalCode !== scopeUpper) return false;
    if (!query) return true;
    const haystack = [
      c.hospitalCode,
      c.deskLabel,
      c.deviceId,
      c.title,
      c.why,
      c.fix,
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(query);
  });

  // ── 4. Sort: critical first, then hospitalCode, deskLabel, category ─────────
  filtered.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === "critical" ? -1 : 1;
    const h = a.hospitalCode.localeCompare(b.hospitalCode);
    if (h !== 0) return h;
    const d = a.deskLabel.localeCompare(b.deskLabel);
    if (d !== 0) return d;
    return a.category.localeCompare(b.category);
  });

  return filtered;
}

/**
 * Render modern glassmorphism Complaints Panel HTML string.
 */
export function renderComplaintsPanel({ complaints = [], activeFilter = "all" } = {}) {
  const list = Array.isArray(complaints) ? complaints : [];
  const resolvedMap = getResolvedComplaintsMap();
  const active = list.filter((c) => !resolvedMap[c.id]);
  const resolved = list.filter((c) => Boolean(resolvedMap[c.id]));

  const validFilters = new Set(["all", "critical", "warn", "resolved"]);
  const normFilter = validFilters.has(activeFilter) ? activeFilter : "all";
  const critCount = active.filter((c) => c.severity === "critical").length;
  const warnCount = active.filter((c) => c.severity === "warn").length;

  let visible = active;
  if (normFilter === "critical") visible = active.filter((c) => c.severity === "critical");
  else if (normFilter === "warn") visible = active.filter((c) => c.severity === "warn");
  else if (normFilter === "resolved") visible = resolved;

  const styles = `
<style id="ac-ui-styles">
  .ac-wrap { display: flex; flex-direction: column; gap: 12px; }
  .ac-summary {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
    gap: 10px; padding: 12px 14px; border-radius: 14px;
    background: linear-gradient(135deg, rgba(255,255,255,0.86), rgba(248,250,252,0.78));
    backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
    border: 1px solid rgba(148,163,184,0.28);
    box-shadow: 0 4px 18px rgba(15,23,42,0.05);
  }
  .ac-stats { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
  .ac-stat {
    display: inline-flex; align-items: baseline; gap: 6px; padding: 4px 10px;
    border-radius: 999px; font-size: 12px; font-weight: 600;
    background: rgba(241,245,249,0.9); color: #334155; border: 1px solid rgba(148,163,184,0.22);
  }
  .ac-stat strong { font-size: 13px; color: #0f172a; }
  .ac-stat-crit { background: rgba(254,226,226,0.75); border-color: rgba(239,68,68,0.28); color: #991b1b; }
  .ac-stat-crit strong { color: #b91c1c; }
  .ac-stat-warn { background: rgba(254,243,199,0.75); border-color: rgba(245,158,11,0.3); color: #92400e; }
  .ac-stat-warn strong { color: #b45309; }
  .ac-stat-res { background: rgba(220,252,231,0.78); border-color: rgba(34,197,94,0.28); color: #166534; }
  .ac-stat-res strong { color: #15803d; }
  .ac-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .ac-pills { display: inline-flex; flex-wrap: wrap; padding: 3px; gap: 2px; border-radius: 10px; background: rgba(226,232,240,0.65); }
  .ac-pill {
    border: 0; background: transparent; color: #475569; font-size: 12px; font-weight: 600;
    padding: 5px 10px; border-radius: 8px; cursor: pointer; transition: all .15s ease;
  }
  .ac-pill:hover { color: #0f172a; background: rgba(255,255,255,0.55); }
  .ac-pill.active { background: #ffffff; color: #0f172a; box-shadow: 0 1px 4px rgba(15,23,42,0.1); }
  .ac-btn {
    display: inline-flex; align-items: center; gap: 5px;
    padding: 6px 11px; border-radius: 9px; font-size: 12px; font-weight: 600;
    border: 1px solid rgba(148,163,184,0.35); background: rgba(255,255,255,0.92);
    color: #0f172a; cursor: pointer; transition: all .15s ease;
  }
  .ac-btn:hover:not(:disabled) { background: #f8fafc; border-color: #64748b; transform: translateY(-1px); }
  .ac-btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .ac-btn-primary {
    background: linear-gradient(135deg, #0f172a, #1e293b); color: #ffffff; border-color: transparent;
  }
  .ac-btn-primary:hover:not(:disabled) { background: linear-gradient(135deg, #1e293b, #334155); border-color: transparent; }
  .ac-btn-resolve {
    background: rgba(240,253,244,0.95); border-color: rgba(34,197,94,0.45); color: #166534;
  }
  .ac-btn-resolve:hover:not(:disabled) { background: #dcfce7; border-color: #16a34a; color: #14532d; }
  .ac-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(360px, 1fr)); gap: 12px; }
  .ac-card {
    display: flex; flex-direction: column; gap: 10px; padding: 14px; border-radius: 14px;
    background: rgba(255,255,255,0.88);
    backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
    border: 1px solid rgba(148,163,184,0.26);
    border-left: 4px solid #f59e0b;
    box-shadow: 0 4px 16px rgba(15,23,42,0.05);
  }
  .ac-card.critical { border-left-color: #ef4444; background: linear-gradient(160deg, rgba(255,255,255,0.95), rgba(254,242,242,0.52)); }
  .ac-card.resolved { border-left-color: #22c55e; background: linear-gradient(160deg, rgba(255,255,255,0.94), rgba(240,253,244,0.62)); }
  .ac-card-head { display: flex; flex-direction: column; gap: 6px; }
  .ac-badges { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .ac-badge {
    font-size: 10px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase;
    padding: 3px 8px; border-radius: 999px;
  }
  .ac-badge-crit { background: #fee2e2; color: #b91c1c; }
  .ac-badge-warn { background: #fef3c7; color: #92400e; }
  .ac-badge-res { background: #dcfce7; color: #166534; }
  .ac-badge-hosp { color: #ffffff; }
  .ac-meta { font-size: 11.5px; color: #64748b; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .ac-meta strong { color: #1e293b; font-weight: 600; }
  .ac-detected { font-size: 11.5px; color: #475569; font-weight: 500; }
  .ac-title { font-size: 14px; font-weight: 700; color: #0f172a; line-height: 1.3; margin: 0; }
  .ac-box {
    padding: 8px 10px; border-radius: 10px; font-size: 12.2px; line-height: 1.45;
    border: 1px solid rgba(148,163,184,0.18); white-space: pre-line;
  }
  .ac-box-why { background: rgba(248,250,252,0.92); color: #334155; }
  .ac-box-fix { background: rgba(240,253,244,0.72); border-color: rgba(34,197,94,0.22); color: #14532d; }
  .ac-box-label {
    display: block; font-size: 10px; font-weight: 700; text-transform: uppercase;
    letter-spacing: 0.05em; margin-bottom: 3px; opacity: 0.78;
  }
  .ac-evidence {
    font-size: 11px; color: #64748b; padding: 2px 2px 0;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    word-break: break-word;
  }
  .ac-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: auto; padding-top: 2px; }
  .ac-empty {
    padding: 36px 20px; text-align: center; border-radius: 14px;
    background: linear-gradient(135deg, rgba(240,253,244,0.85), rgba(255,255,255,0.85));
    border: 1px solid rgba(34,197,94,0.28); color: #166534;
    font-size: 15px; font-weight: 600;
  }
  .ac-empty-sub { margin-top: 6px; font-size: 12.5px; font-weight: 400; color: #475569; }
  .ac-subsection-title {
    font-size: 13px; font-weight: 700; color: #166534; margin: 2px 0 0;
    display: flex; align-items: center; gap: 6px;
  }
  @media (max-width: 640px) {
    .ac-grid { grid-template-columns: 1fr; }
    .ac-summary { padding: 10px; }
  }
</style>`;

  const summaryBar = `
<div class="ac-summary">
  <div class="ac-stats">
    <span class="ac-stat">Active <strong>${active.length}</strong></span>
    <span class="ac-stat ac-stat-crit">Critical <strong>${critCount}</strong></span>
    <span class="ac-stat ac-stat-warn">Warnings <strong>${warnCount}</strong></span>
    <span class="ac-stat ac-stat-res">Resolved <strong>${resolved.length}</strong></span>
  </div>
  <div class="ac-controls">
    <div class="ac-pills" role="tablist" aria-label="Filter complaints">
      <button type="button" class="ac-pill${normFilter === "all" ? " active" : ""}" data-ac-filter="all">All Active (${active.length})</button>
      <button type="button" class="ac-pill${normFilter === "critical" ? " active" : ""}" data-ac-filter="critical">Critical (${critCount})</button>
      <button type="button" class="ac-pill${normFilter === "warn" ? " active" : ""}" data-ac-filter="warn">Warnings (${warnCount})</button>
      <button type="button" class="ac-pill${normFilter === "resolved" ? " active" : ""}" data-ac-filter="resolved">✅ Resolved (${resolved.length})</button>
    </div>
    <button type="button" id="acCopyAllBtn" class="ac-btn ac-btn-primary"${active.length === 0 ? " disabled" : ""}>📋 Copy All</button>
  </div>
</div>`;

  if (normFilter === "resolved") {
    if (resolved.length === 0) {
      return `${styles}<div class="ac-wrap">${summaryBar}<div class="ac-empty">No resolved complaints yet<div class="ac-empty-sub">Mark an active complaint with <strong>✓ Resolve</strong> once it has been fixed.</div></div></div>`;
    }
    const resolvedCards = resolved.map((c) => {
      const hospMeta = HOSPITAL_META[c.hospitalCode] || { color: "#475569" };
      const resolvedAt = resolvedMap[c.id];
      const resolvedLabel = formatDetectedDateTime(resolvedAt);
      const metaBits = [`<strong>${escapeHtml(c.deskLabel)}</strong>`];
      if (c.deviceId) metaBits.push(`<span>${escapeHtml(shortDeviceId(c.deviceId))}</span>`);
      if (c.appVersion) metaBits.push(`<span>v${escapeHtml(String(c.appVersion).replace(/^v/i, ""))}</span>`);

      return `
<article class="ac-card resolved">
  <div class="ac-card-head">
    <div class="ac-badges">
      <span class="ac-badge ac-badge-res">✅ Resolved</span>
      <span class="ac-badge ac-badge-hosp" style="background:${escapeHtml(hospMeta.color)}">${escapeHtml(c.hospitalCode)}</span>
    </div>
    <div class="ac-meta">${metaBits.join(" • ")}</div>
    <div class="ac-detected">🕒 Detected: ${escapeHtml(c.detectedLabel || "Never connected")}</div>
    <div class="ac-detected">✅ Resolved: ${escapeHtml(resolvedLabel)}</div>
    <h4 class="ac-title">${escapeHtml(c.title)}</h4>
  </div>
  <div class="ac-box ac-box-why"><span class="ac-box-label">Why</span>${escapeHtml(c.why)}</div>
  <div class="ac-box ac-box-fix"><span class="ac-box-label">What To Do</span>${escapeHtml(c.fix)}</div>
  ${c.evidence ? `<div class="ac-evidence">${escapeHtml(c.evidence)}</div>` : ""}
  <div class="ac-actions">
    <button type="button" class="ac-btn" data-ac-reopen="${escapeHtml(c.id)}">↩ Reopen</button>
    <button type="button" class="ac-btn" data-ac-hosp="${escapeHtml(c.hospitalCode)}">📞 View Calls</button>
  </div>
</article>`;
    }).join("");
    return `${styles}<div class="ac-wrap">${summaryBar}<div class="ac-subsection-title">✅ Resolved Complaints (${resolved.length})</div><div class="ac-grid">${resolvedCards}</div></div>`;
  }

  if (active.length === 0) {
    const sub = resolved.length > 0
      ? `All detected issues are marked resolved (${resolved.length}). Switch to <strong>Resolved</strong> to review or reopen.`
      : "No offline devices, permission gaps, outdated APKs, or missing recordings detected.";
    return `${styles}<div class="ac-wrap">${summaryBar}<div class="ac-empty">✅ All phones &amp; recordings are healthy<div class="ac-empty-sub">${sub}</div></div></div>`;
  }

  if (visible.length === 0) {
    const label = normFilter === "critical" ? "critical complaints" : "warnings";
    return `${styles}<div class="ac-wrap">${summaryBar}<div class="ac-empty">✅ No ${label} right now<div class="ac-empty-sub">Switch to <strong>All Active</strong> to view remaining items.</div></div></div>`;
  }

  const cardsHtml = visible.map((c) => {
    const hospMeta = HOSPITAL_META[c.hospitalCode] || { color: "#475569" };
    const isCrit = c.severity === "critical";
    const metaBits = [`<strong>${escapeHtml(c.deskLabel)}</strong>`];
    if (c.deviceId) metaBits.push(`<span>${escapeHtml(shortDeviceId(c.deviceId))}</span>`);
    if (c.appVersion) metaBits.push(`<span>v${escapeHtml(String(c.appVersion).replace(/^v/i, ""))}</span>`);

    return `
<article class="ac-card${isCrit ? " critical" : ""}">
  <div class="ac-card-head">
    <div class="ac-badges">
      <span class="ac-badge ${isCrit ? "ac-badge-crit" : "ac-badge-warn"}">${isCrit ? "Critical" : "Warning"}</span>
      <span class="ac-badge ac-badge-hosp" style="background:${escapeHtml(hospMeta.color)}">${escapeHtml(c.hospitalCode)}</span>
    </div>
    <div class="ac-meta">${metaBits.join(" • ")}</div>
    <div class="ac-detected">🕒 Detected: ${escapeHtml(c.detectedLabel || "Never connected")}</div>
    <h4 class="ac-title">${escapeHtml(c.title)}</h4>
  </div>
  <div class="ac-box ac-box-why"><span class="ac-box-label">Why</span>${escapeHtml(c.why)}</div>
  <div class="ac-box ac-box-fix"><span class="ac-box-label">What To Do</span>${escapeHtml(c.fix)}</div>
  ${c.evidence ? `<div class="ac-evidence">${escapeHtml(c.evidence)}</div>` : ""}
  <div class="ac-actions">
    <button type="button" class="ac-btn ac-btn-resolve" data-ac-resolve="${escapeHtml(c.id)}">✓ Resolve</button>
    <button type="button" class="ac-btn ac-btn-primary" data-ac-copy="${escapeHtml(c.id)}">📋 Copy Fix Steps</button>
    <button type="button" class="ac-btn" data-ac-hosp="${escapeHtml(c.hospitalCode)}">📞 View Calls</button>
  </div>
</article>`;
  }).join("");

  return `${styles}<div class="ac-wrap">${summaryBar}<div class="ac-grid">${cardsHtml}</div></div>`;
}

async function copyTextToClipboard(text) {
  if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  if (typeof document === "undefined") return false;
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

/**
 * Bind interactive events inside the rendered Complaints panel.
 */
export function bindComplaintsEvents(bodyEl, { complaints = [], onFilterChange, onOpenCalls, onToast, onResolutionChange } = {}) {
  if (!bodyEl) return;
  const list = Array.isArray(complaints) ? complaints : [];
  const toast = (msg, type = "success") => {
    if (typeof onToast === "function") onToast(msg, type);
  };
  const notifyResolution = () => {
    if (typeof onResolutionChange === "function") {
      onResolutionChange();
    } else if (typeof onFilterChange === "function") {
      const currentFilter = bodyEl.querySelector(".ac-pill.active")?.getAttribute("data-ac-filter") || "all";
      onFilterChange(currentFilter);
    }
  };

  bodyEl.querySelectorAll("[data-ac-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const val = btn.getAttribute("data-ac-filter") || "all";
      if (typeof onFilterChange === "function") onFilterChange(val);
    });
  });

  bodyEl.querySelectorAll("[data-ac-resolve]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-ac-resolve");
      if (!id) return;
      const map = getResolvedComplaintsMap();
      map[id] = new Date().toISOString();
      saveResolvedComplaintsMap(map);
      toast("Complaint marked resolved");
      notifyResolution();
    });
  });

  bodyEl.querySelectorAll("[data-ac-reopen]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-ac-reopen");
      if (!id) return;
      const map = getResolvedComplaintsMap();
      delete map[id];
      saveResolvedComplaintsMap(map);
      toast("Complaint reopened");
      notifyResolution();
    });
  });

  bodyEl.querySelectorAll("[data-ac-copy]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-ac-copy");
      const item = list.find((c) => c.id === id);
      if (!item) return;
      const ok = await copyTextToClipboard(item.copyText);
      toast(ok ? `Copied fix steps for ${item.hospitalCode}` : "Could not copy to clipboard", ok ? "success" : "error");
    });
  });

  const copyAllBtn = bodyEl.querySelector("#acCopyAllBtn");
  if (copyAllBtn) {
    copyAllBtn.addEventListener("click", async () => {
      const resolvedMap = getResolvedComplaintsMap();
      const activeList = list.filter((c) => !resolvedMap[c.id]);
      if (activeList.length === 0) return;
      const header = `*Santasa CRM — Action Required (${activeList.length} item${activeList.length === 1 ? "" : "s"})*`;
      const payload = [header, ...activeList.map((c, idx) => `${idx + 1}. ${c.copyText}`)].join("\n\n---\n\n");
      const ok = await copyTextToClipboard(payload);
      toast(ok ? `Copied ${activeList.length} complaint${activeList.length === 1 ? "" : "s"} for WhatsApp` : "Could not copy to clipboard", ok ? "success" : "error");
    });
  }

  bodyEl.querySelectorAll("[data-ac-hosp]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const hosp = btn.getAttribute("data-ac-hosp") || "ALL";
      if (typeof onOpenCalls === "function") onOpenCalls(hosp);
    });
  });
}
