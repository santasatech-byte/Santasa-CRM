// ============================================================================
// Santasa CRM — Super Admin Reports Generator & Unified Control Center
// Owns:
//   (1) Daily / Weekly / Monthly Report Generator across SSM, SHH, SMH, EDC
//       with Incoming, Outgoing, Missed Calls, Followup Stage, Followups Taken,
//       Numbers Needing Attention (1-click Dial, Personal WhatsApp, Open Lead),
//       Export CSV, and Print.
//   (2) Single-Screen Unified Admin Control Center (Reports, Calls w/ audio,
//       Leads, Followups, Reminders, Call Recordings) across all 4 hospitals.
// ============================================================================
import { supabase } from "./supabase.js";
import { renderMetaAdsPanel, bindMetaAdsEvents, fetchAllSantasaLeads } from "./meta_ads.js";
import { computeAdminComplaints, renderComplaintsPanel, bindComplaintsEvents, countActiveComplaints } from "./admin_complaints.js";

export const HOSPITAL_CODES = ["SSM", "SHH", "SMH", "EDC"];

export const HOSPITALS = {
  SSM: {
    code: "SSM",
    id: "hosp-ssm-c13526e4",
    name: "SSM Multi Speciality Hospital, Hassan",
    city: "Hassan",
    badgeClass: "ssm",
    color: "#0891b2",
  },
  SHH: {
    code: "SHH",
    id: "hosp-shh-fd72cfcc",
    name: "Santasa IVF Centre, Hassan",
    city: "Hassan",
    badgeClass: "shh",
    color: "#0d9488",
  },
  SMH: {
    code: "SMH",
    id: "hosp-smh-42546563",
    name: "Santasa Fertility & IVF, Mysore",
    city: "Mysore",
    badgeClass: "smh",
    color: "#6366f1",
  },
  EDC: {
    code: "EDC",
    id: "hosp-edc-7a8b9c0d",
    name: "Expert Diagnostic Center",
    city: "Hassan",
    badgeClass: "edc",
    color: "#d97706",
  },
};

const _callbacks = {
  onOpenLead: null,
  onOpenLeadCreate: null,
  onToast: null,
  getCurrentUser: null,
};

const _state = {
  data: {
    leads: [],
    calls: [],
    followups: [],
    reminders: [],
    staff: [],
    deviceMessages: [],
    deviceHeartbeats: [],
    auditLogs: [],
    loadedAt: null,
  },
  counts: {
    leads: null,
    calls: null,
    followups: null,
    reminders: null,
    deviceMessages: null,
  },
  loading: false,
  reportPeriod: "daily", // daily | weekly | monthly
  reportScope: "ALL", // ALL | SSM | SHH | SMH | EDC
  unifiedTab: "overview", // overview | complaints | calls-hub | leads-hub | reports-hub | admin-hub
  callsSubTab: "calls", // calls | recordings | phone-tracker
  leadsSubTab: "meta-ads", // meta-ads | leads
  reportsSubTab: "reports", // reports | eod-report
  adminSubTab: "users", // users | followups | reminders | audit-log
  complaintsFilter: "all", // all | critical | warn
  eodSectionFilter: "all", // all | daily | weekly | monthly
  unifiedScope: "ALL",
  unifiedDevice: "ALL",
  unifiedSearch: "",
  phoneTrackerDevice: "ALL", // ALL | <hospitalCode>::<deviceId|desk:label>
  phoneTrackerChannel: "calls", // calls | sms | whatsapp | email
  callDirectionFilter: "ALL",
  callStatusFilter: "ALL",
  leadStatusFilter: "ALL",
  reminderStatusFilter: "ALL",
};

// ── Helpers ──────────────────────────────────────────────────────────────────
function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function notify(msg, type = "info") {
  if (typeof _callbacks.onToast === "function") {
    _callbacks.onToast(msg, type);
  } else if (typeof window !== "undefined" && typeof window.showToast === "function") {
    window.showToast(msg, type);
  } else {
    console.log(`[AdminReports:${type}]`, msg);
  }
}

export function resolveHospitalCode(row) {
  if (!row) return "SSM";
  const code = (row.hospital_code || "").toUpperCase().trim();
  if (HOSPITALS[code]) return code;

  const hid = (row.hospital_id || "").toLowerCase();
  if (hid.includes("edc") || hid === HOSPITALS.EDC.id) return "EDC";
  if (hid.includes("shh") || hid === HOSPITALS.SHH.id) return "SHH";
  if (hid.includes("smh") || hid === HOSPITALS.SMH.id) return "SMH";
  if (hid.includes("ssm") || hid === HOSPITALS.SSM.id) return "SSM";
  return "SSM";
}

export function getHospitalMeta(codeOrRow) {
  const code = typeof codeOrRow === "string" ? codeOrRow.toUpperCase() : resolveHospitalCode(codeOrRow);
  return HOSPITALS[code] || HOSPITALS.SSM;
}

function core10Phone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function formatDateTime(dStr) {
  if (!dStr) return "—";
  const d = new Date(dStr);
  if (Number.isNaN(d.getTime())) return String(dStr);
  return d.toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function isCallbackStatus(status) {
  const s = (status || "").toLowerCase();
  return s.includes("callback") || s === "completed";
}

function isPendingMissedCall(status) {
  const s = (status || "").toLowerCase();
  if (!s || s.includes("callback") || s.includes("done") || s === "completed") return false;
  return s.includes("miss") || s.includes("not answered") || s.includes("reject");
}

function isFollowupStageLead(lead) {
  const s = (lead?.lead_status || "").toLowerCase();
  return s.includes("follow") || s.includes("appointment");
}

function isIncomingCall(call) {
  return (call?.direction || "").toLowerCase().includes("in");
}

function isOutgoingCall(call) {
  return (call?.direction || "").toLowerCase().includes("out");
}

function getPeriodBounds(period = "daily", referenceDate = new Date()) {
  const ref = new Date(referenceDate);
  const end = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate(), 23, 59, 59, 999);
  let start;
  if (period === "weekly") {
    start = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - 6, 0, 0, 0, 0);
  } else if (period === "monthly") {
    start = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - 29, 0, 0, 0, 0);
  } else {
    start = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate(), 0, 0, 0, 0);
  }
  return {
    startDate: start,
    endDate: end,
    startIso: start.toISOString(),
    endIso: end.toISOString(),
  };
}

function inRange(dateStr, startMs, endMs) {
  if (!dateStr) return false;
  const ms = new Date(dateStr).getTime();
  return !Number.isNaN(ms) && ms >= startMs && ms <= endMs;
}

function dialNumber(phone) {
  const clean = String(phone || "").trim();
  if (!clean) {
    notify("No phone number available to dial.", "error");
    return;
  }
  window.open(`tel:${clean}`, "_self");
}

function triggerWhatsApp(item) {
  const phone = item.phone || item.primary_phone || item.phone_number || "";
  const patientName = item.patientName || item.patient_name || "Patient";
  const hospitalCode = item.hospitalCode || resolveHospitalCode(item);
  const leadId = item.leadId || item.lead_id || null;
  const reminderType = item.type || item.reminder_type || "followup";

  if (typeof window !== "undefined" && window.SantasaReminders?.openWhatsAppModal) {
    window.SantasaReminders.openWhatsAppModal({
      phone,
      patientName,
      hospitalCode,
      leadId,
      reminderType,
      dueAt: item.dueAt || item.due_at || null,
      id: leadId,
      lead_id: leadId,
      patient_name: patientName,
      primary_phone: phone,
      phone_number: phone,
      hospital_code: hospitalCode,
      reminder_type: reminderType,
    });
    return;
  }

  const digits = core10Phone(phone);
  if (!digits) {
    notify("No valid phone number for WhatsApp.", "error");
    return;
  }
  const meta = getHospitalMeta(hospitalCode);
  const msg = encodeURIComponent(
    `Dear ${patientName},\n\nGreetings from ${meta.name}, ${meta.city}! We noticed your recent inquiry and wanted to follow up with you.\n\nWarm regards,\n${meta.name} Patient Care`
  );
  window.open(`https://wa.me/91${digits}?text=${msg}`, "_blank", "noopener");
}

function triggerOpenLead(item) {
  const leadId = item.leadId || item.lead_id || item.id;
  const phone = item.phone || item.primary_phone || item.phone_number || "";
  if (leadId) {
    if (typeof _callbacks.onOpenLead === "function") {
      _callbacks.onOpenLead(leadId);
      return;
    }
    if (typeof window !== "undefined" && typeof window.openUpdateClientLead === "function") {
      window.openUpdateClientLead(leadId);
      return;
    }
  }
  if (phone) {
    if (typeof _callbacks.onOpenLeadCreate === "function") {
      _callbacks.onOpenLeadCreate(phone, "inbound");
      return;
    }
    if (typeof window !== "undefined" && typeof window.openLeadCreateWithPhone === "function") {
      window.openLeadCreateWithPhone(phone, "inbound");
      return;
    }
  }
  notify("No linked lead found for this record.", "info");
}

// ── Styles (injected once) ───────────────────────────────────────────────────
function injectStyles() {
  if (typeof document === "undefined" || document.getElementById("santasa-admin-reports-styles")) return;
  const style = document.createElement("style");
  style.id = "santasa-admin-reports-styles";
  style.textContent = `
    .sar-wrap { display: flex; flex-direction: column; gap: 1rem; }
    .sar-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.75rem; background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 0.85rem 1.1rem; }
    .sar-btn-group { display: inline-flex; flex-wrap: wrap; gap: 0.45rem; background: #f1f5f9; padding: 0.32rem; border-radius: 10px; border: 1px solid #e2e8f0; }
    .sar-tab-btn { border: none; background: transparent; color: #475569; font-size: 13px; font-weight: 600; padding: 0.5rem 0.95rem; border-radius: 7px; cursor: pointer; transition: all 0.15s ease; display: inline-flex; align-items: center; gap: 0.4rem; white-space: nowrap; }
    .sar-tab-btn:hover { color: #0f172a; background: rgba(255,255,255,0.75); }
    .sar-tab-btn.active { background: #0d9488; color: #fff; box-shadow: 0 2px 6px rgba(13,148,136,0.28); }
    .sar-subpills { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 0.35rem; padding: 0.32rem 0.4rem; margin-bottom: 0.85rem; background: rgba(255,255,255,0.72); backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px); border: 1px solid rgba(226,232,240,0.9); border-radius: 999px; box-shadow: 0 2px 8px rgba(15,23,42,0.04); }
    .sar-subpill { border: 1px solid transparent; background: transparent; color: #475569; font-size: 12px; font-weight: 600; padding: 0.34rem 0.82rem; border-radius: 999px; cursor: pointer; display: inline-flex; align-items: center; gap: 0.35rem; transition: all 0.15s ease; white-space: nowrap; }
    .sar-subpill:hover { color: #0f172a; background: rgba(241,245,249,0.9); }
    .sar-subpill.active { background: #0f172a; color: #fff; box-shadow: 0 1px 4px rgba(15,23,42,0.2); }
    .sar-subpill .sar-badge-count { background: #e2e8f0; color: #334155; }
    .sar-subpill.active .sar-badge-count { background: rgba(255,255,255,0.22); color: #fff; }
    .sar-badge-crit { background: #dc2626 !important; color: #fff !important; }
    .sar-badge-warn { background: #f59e0b !important; color: #fff !important; }
    .sar-tab-btn.active .sar-badge-crit { background: #fee2e2 !important; color: #b91c1c !important; }
    .sar-tab-btn.active .sar-badge-warn { background: #fef3c7 !important; color: #92400e !important; }
    @media (max-width: 720px) {
      .sar-btn-group { width: 100%; justify-content: flex-start; overflow-x: auto; flex-wrap: nowrap; }
      .sar-tab-btn { flex: 0 0 auto; padding: 0.45rem 0.78rem; font-size: 12.2px; }
      .sar-subpills { max-width: 100%; overflow-x: auto; flex-wrap: nowrap; border-radius: 12px; }
      .sar-subpill { flex: 0 0 auto; }
    }
    .sar-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
    .sar-btn { border: 1px solid #cbd5e1; background: #fff; color: #1e293b; font-size: 12px; font-weight: 600; padding: 0.42rem 0.75rem; border-radius: 7px; cursor: pointer; display: inline-flex; align-items: center; gap: 0.35rem; transition: all 0.15s ease; }
    .sar-btn:hover { background: #f8fafc; border-color: #94a3b8; }
    .sar-btn-primary { background: #0d9488; color: #fff; border-color: #0d9488; }
    .sar-btn-primary:hover { background: #0f766e; }
    .sar-btn-wa { background: #16a34a; color: #fff; border-color: #16a34a; }
    .sar-btn-wa:hover { background: #15803d; }
    .sar-btn-dial { background: #0284c7; color: #fff; border-color: #0284c7; }
    .sar-btn-dial:hover { background: #0369a1; }
    .sar-btn-sm { padding: 0.28rem 0.55rem; font-size: 11.5px; border-radius: 5px; }
    .sar-kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(165px, 1fr)); gap: 0.75rem; }
    .sar-kpi-card { background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 0.9rem 1rem; border-left: 4px solid #0d9488; }
    .sar-kpi-card.in { border-left-color: #0284c7; }
    .sar-kpi-card.out { border-left-color: #6366f1; }
    .sar-kpi-card.miss { border-left-color: #dc2626; }
    .sar-kpi-card.fup { border-left-color: #d97706; }
    .sar-kpi-card.done { border-left-color: #16a34a; }
    .sar-kpi-label { font-size: 11.5px; font-weight: 600; color: #64748b; text-transform: uppercase; letter-spacing: 0.03em; }
    .sar-kpi-val { font-size: 1.55rem; font-weight: 800; color: #0f172a; margin-top: 0.2rem; }
    .sar-kpi-sub { font-size: 11px; color: #64748b; margin-top: 0.15rem; }
    .tenant-pill.edc { background: #fef3c7; color: #b45309; border: 1px solid #fcd34d; }
    .sar-badge-count { background: rgba(255,255,255,0.22); padding: 1px 6px; border-radius: 999px; font-size: 11px; }
    .sar-tab-btn:not(.active) .sar-badge-count { background: #e2e8f0; color: #334155; }
    .sar-attention-empty { text-align: center; padding: 1.5rem; color: #16a34a; font-weight: 600; font-size: 13px; }
  `;
  document.head.appendChild(style);
}

// ── Data Fetching & Caching ──────────────────────────────────────────────────
export function setAdminData(partial = {}) {
  if (Array.isArray(partial.leads)) _state.data.leads = partial.leads;
  if (Array.isArray(partial.calls)) _state.data.calls = partial.calls;
  if (Array.isArray(partial.followups)) _state.data.followups = partial.followups;
  if (Array.isArray(partial.reminders)) _state.data.reminders = partial.reminders;
  if (Array.isArray(partial.staff)) _state.data.staff = partial.staff;
  if (Array.isArray(partial.deviceMessages)) _state.data.deviceMessages = partial.deviceMessages;
  if (Array.isArray(partial.deviceHeartbeats)) _state.data.deviceHeartbeats = partial.deviceHeartbeats;
  if (Array.isArray(partial.auditLogs)) _state.data.auditLogs = partial.auditLogs;
  _state.data.loadedAt = new Date().toISOString();
}

let _fetchInFlight = null;

export async function fetchAdminControlCenterData({ force = false } = {}) {
  if (!force && _state.data.loadedAt && _state.data.calls.length + _state.data.leads.length > 0) {
    return _state.data;
  }
  if (_fetchInFlight) return _fetchInFlight;

  _state.loading = true;
  _fetchInFlight = (async () => {
    try {
      const [leadsRes, callsRes, followupsRes, remindersRes, staffRes, msgRes, hbRes, auditRes, hospRes] = await Promise.allSettled([
        supabase.from("leads").select("*", { count: "exact" }).order("updated_at", { ascending: false, nullsFirst: false }).order("created_at", { ascending: false }).limit(2000),
        supabase.from("calls").select("*", { count: "exact" }).order("started_at", { ascending: false }).limit(2000),
        supabase.from("followups").select("*, leads(patient_name, primary_phone, lead_status, hospital_code)", { count: "exact" }).order("scheduled_at", { ascending: false }).limit(1000),
        supabase.from("reminders").select("*", { count: "exact" }).order("created_at", { ascending: false }).limit(1000),
        supabase.from("profiles").select("*").order("full_name", { ascending: true }),
        supabase.from("device_messages").select("*", { count: "exact" }).order("occurred_at", { ascending: false }).limit(1000),
        supabase.from("device_heartbeats").select("*").order("last_seen_at", { ascending: false }).limit(100),
        supabase.from("audit_logs").select("*").order("created_at", { ascending: false }).limit(300),
        supabase.from("hospitals").select("*").eq("is_active", true).order("created_at", { ascending: true }),
      ]);

      if (hospRes.status === "fulfilled" && !hospRes.value.error && Array.isArray(hospRes.value.data)) {
        hospRes.value.data.forEach((h) => {
          const code = String(h.code || "").toUpperCase().trim();
          if (!code || code === "SANTASA-HQ") return;
          if (!HOSPITALS[code]) {
            HOSPITALS[code] = {
              code,
              id: h.id,
              name: h.name || code,
              city: h.city || "",
              badgeClass: "ssm",
              color: "#0ea5e9",
            };
          } else {
            HOSPITALS[code].id = h.id;
            if (h.name) HOSPITALS[code].name = h.name;
            if (h.city) HOSPITALS[code].city = h.city;
          }
          if (!HOSPITAL_CODES.includes(code)) HOSPITAL_CODES.push(code);
        });
      }

    if (leadsRes.status === "fulfilled" && !leadsRes.value.error && Array.isArray(leadsRes.value.data)) {
      _state.data.leads = leadsRes.value.data;
      if (typeof leadsRes.value.count === "number") _state.counts.leads = leadsRes.value.count;
    }
    if (callsRes.status === "fulfilled" && !callsRes.value.error && Array.isArray(callsRes.value.data)) {
      _state.data.calls = callsRes.value.data;
      if (typeof callsRes.value.count === "number") _state.counts.calls = callsRes.value.count;
    }
    if (followupsRes.status === "fulfilled" && !followupsRes.value.error && Array.isArray(followupsRes.value.data)) {
      _state.data.followups = followupsRes.value.data;
      if (typeof followupsRes.value.count === "number") _state.counts.followups = followupsRes.value.count;
    }
    if (remindersRes.status === "fulfilled" && !remindersRes.value.error && Array.isArray(remindersRes.value.data)) {
      _state.data.reminders = remindersRes.value.data;
      if (typeof remindersRes.value.count === "number") _state.counts.reminders = remindersRes.value.count;
    }
    if (staffRes.status === "fulfilled" && !staffRes.value.error && Array.isArray(staffRes.value.data)) {
      _state.data.staff = staffRes.value.data;
    }
    if (msgRes.status === "fulfilled" && !msgRes.value.error && Array.isArray(msgRes.value.data)) {
      _state.data.deviceMessages = msgRes.value.data;
      if (typeof msgRes.value.count === "number") _state.counts.deviceMessages = msgRes.value.count;
    } else if (msgRes.status === "fulfilled" && msgRes.value.error) {
      console.warn("device_messages query skipped:", msgRes.value.error.message);
    }
    if (hbRes.status === "fulfilled" && !hbRes.value.error && Array.isArray(hbRes.value.data)) {
      _state.data.deviceHeartbeats = hbRes.value.data;
    }
    if (auditRes.status === "fulfilled" && !auditRes.value.error && Array.isArray(auditRes.value.data)) {
      _state.data.auditLogs = auditRes.value.data;
    }
    _state.data.loadedAt = new Date().toISOString();
  } catch (err) {
    console.warn("fetchAdminControlCenterData error:", err);
  } finally {
    _state.loading = false;
    _fetchInFlight = null;
  }
  })();
  return _fetchInFlight;
}

// ── Report Computation ───────────────────────────────────────────────────────
export function computeHospitalReport({
  period = "daily",
  scope = "ALL",
  referenceDate = new Date(),
  data = _state.data,
} = {}) {
  const { startDate, endDate, startIso, endIso } = getPeriodBounds(period, referenceDate);
  const startMs = startDate.getTime();
  const endMs = endDate.getTime();
  const nowMs = Date.now();

  const leads = Array.isArray(data?.leads) ? data.leads : [];
  const calls = Array.isArray(data?.calls) ? data.calls : [];
  const followups = Array.isArray(data?.followups) ? data.followups : [];
  const reminders = Array.isArray(data?.reminders) ? data.reminders : [];

  const targetCodes = scope && scope !== "ALL" && HOSPITALS[scope] ? [scope] : HOSPITAL_CODES;

  const byHospital = targetCodes.map((code) => {
    const meta = HOSPITALS[code];
    const hCalls = calls.filter(
      (c) => resolveHospitalCode(c) === code && inRange(c.started_at || c.created_at, startMs, endMs)
    );
    const hLeads = leads.filter((l) => resolveHospitalCode(l) === code);
    const hPeriodLeads = hLeads.filter((l) => inRange(l.created_at, startMs, endMs));
    const hFollowups = followups.filter((f) => resolveHospitalCode(f) === code);
    const hReminders = reminders.filter((r) => resolveHospitalCode(r) === code);

    const incoming = hCalls.filter(isIncomingCall).length;
    const outgoing = hCalls.filter(isOutgoingCall).length;
    const missedCalls = hCalls.filter((c) => isPendingMissedCall(c.status)).length;

    const followupStageLeads = hLeads.filter(isFollowupStageLead).length;
    const pendingFollowupReminders = hReminders.filter(
      (r) => r.status === "pending" && (r.reminder_type === "followup" || r.reminder_type === "appointment")
    ).length;
    const followupStageCount = Math.max(followupStageLeads, pendingFollowupReminders);

    const callbackCallsTaken = hCalls.filter((c) => isCallbackStatus(c.status)).length;
    const completedRemindersTaken = hReminders.filter(
      (r) =>
        r.status === "completed" &&
        inRange(r.completed_at || r.updated_at || r.created_at, startMs, endMs)
    ).length;
    const followupsTaken = callbackCallsTaken + completedRemindersTaken;

    return {
      code,
      name: meta.name,
      city: meta.city,
      badgeClass: meta.badgeClass,
      totalCalls: hCalls.length,
      incoming,
      outgoing,
      missedCalls,
      newLeads: hPeriodLeads.length,
      followupStageCount,
      followupStageLeads,
      pendingFollowupReminders,
      followupsTaken,
      callbackCallsTaken,
      completedRemindersTaken,
      totalFollowupsLogged: hFollowups.filter((f) => inRange(f.created_at || f.scheduled_at, startMs, endMs)).length,
    };
  });

  const totals = byHospital.reduce(
    (acc, row) => {
      acc.totalCalls += row.totalCalls;
      acc.incoming += row.incoming;
      acc.outgoing += row.outgoing;
      acc.missedCalls += row.missedCalls;
      acc.newLeads += row.newLeads;
      acc.followupStageCount += row.followupStageCount;
      acc.followupsTaken += row.followupsTaken;
      return acc;
    },
    {
      totalCalls: 0,
      incoming: 0,
      outgoing: 0,
      missedCalls: 0,
      newLeads: 0,
      followupStageCount: 0,
      followupsTaken: 0,
    }
  );

  // Build Numbers Needing Attention (unresolved Missed Calls + overdue Followups)
  const attentionMap = new Map();
  const leadByPhone = new Map();
  leads.forEach((l) => {
    const p = core10Phone(l.primary_phone || l.normalized_phone);
    if (p && !leadByPhone.has(p)) leadByPhone.set(p, l);
  });

  const addAttention = (entry) => {
    if (!targetCodes.includes(entry.hospitalCode)) return;
    const key = `${entry.hospitalCode}:${core10Phone(entry.phone) || entry.id}:${entry.category}`;
    if (!attentionMap.has(key)) {
      attentionMap.set(key, entry);
    }
  };

  // 1. Unresolved Missed Calls from calls table
  calls.forEach((c) => {
    if (!isPendingMissedCall(c.status)) return;
    const hCode = resolveHospitalCode(c);
    const phone = c.phone_number || c.normalized_phone || "";
    const linkedLead = leadByPhone.get(core10Phone(phone));
    addAttention({
      id: `call-${c.id}`,
      category: "Missed Call",
      hospitalCode: hCode,
      phone,
      patientName: c.patient_name || linkedLead?.patient_name || "Unknown Caller",
      leadId: c.lead_id || linkedLead?.id || null,
      dueAt: c.started_at || c.created_at,
      statusLabel: c.status || "Missed",
      type: "missed_call",
      notes: c.notes || "Unresolved missed call — callback pending",
    });
  });

  // 2. Pending Missed Call & Overdue Followup Reminders
  reminders.forEach((r) => {
    if (r.status !== "pending") return;
    const hCode = resolveHospitalCode(r);
    const isMissed = r.reminder_type === "missed_call";
    const dueMs = r.due_at ? new Date(r.due_at).getTime() : 0;
    const isOverdue = !isMissed && dueMs > 0 && dueMs < nowMs;
    if (!isMissed && !isOverdue) return;

    addAttention({
      id: `rem-${r.id}`,
      category: isMissed ? "Missed Call" : "Overdue Followup",
      hospitalCode: hCode,
      phone: r.phone_number || "",
      patientName: r.patient_name || "Patient",
      leadId: r.lead_id || null,
      dueAt: r.due_at || r.created_at,
      statusLabel: isMissed ? "Pending Callback" : "Overdue Reminder",
      type: r.reminder_type || "followup",
      notes: r.notes || "",
    });
  });

  // 3. Overdue Followups from followups table
  followups.forEach((f) => {
    const st = (f.status || "").toLowerCase();
    if (st === "completed" || st === "done" || st === "cancelled" || st === "dismissed") return;
    const schedMs = f.scheduled_at ? new Date(f.scheduled_at).getTime() : 0;
    if (!schedMs || schedMs >= nowMs) return;

    const hCode = resolveHospitalCode(f);
    const phone = f.leads?.primary_phone || f.phone || "";
    addAttention({
      id: `fup-${f.id}`,
      category: "Overdue Followup",
      hospitalCode: hCode,
      phone,
      patientName: f.leads?.patient_name || f.patient_name || "Patient",
      leadId: f.lead_id || null,
      dueAt: f.scheduled_at,
      statusLabel: f.status || "Overdue",
      type: "followup",
      notes: f.notes || "",
    });
  });

  const attentionItems = Array.from(attentionMap.values()).sort((a, b) => {
    return new Date(b.dueAt || 0).getTime() - new Date(a.dueAt || 0).getTime();
  });

  return {
    period,
    scope: targetCodes.length === 1 ? targetCodes[0] : "ALL",
    startDate,
    endDate,
    startIso,
    endIso,
    totals,
    byHospital,
    attentionItems,
  };
}

// ── Export CSV & Print ───────────────────────────────────────────────────────
function csvCell(val) {
  let s = val === null || val === undefined ? "" : String(val);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export function exportReportCsv(report) {
  const rep = report || computeHospitalReport({ period: _state.reportPeriod, scope: _state.reportScope });
  const lines = [];
  lines.push(["Santasa CRM Report", rep.period.toUpperCase(), `Scope: ${rep.scope}`, `Generated: ${new Date().toISOString()}`].map(csvCell).join(","));
  lines.push([]);
  lines.push(["Hospital Code", "Hospital Name", "City", "Incoming", "Outgoing", "Missed Calls", "Followup Stage", "Followups Taken", "New Leads"].map(csvCell).join(","));
  rep.byHospital.forEach((h) => {
    lines.push([h.code, h.name, h.city, h.incoming, h.outgoing, h.missedCalls, h.followupStageCount, h.followupsTaken, h.newLeads].map(csvCell).join(","));
  });
  lines.push(["TOTAL", "All Selected Hospitals", "-", rep.totals.incoming, rep.totals.outgoing, rep.totals.missedCalls, rep.totals.followupStageCount, rep.totals.followupsTaken, rep.totals.newLeads].map(csvCell).join(","));
  lines.push([]);
  lines.push(["Numbers Needing Attention"]);
  lines.push(["Category", "Hospital", "Patient Name", "Phone", "Status", "Due / Call Time", "Notes"].map(csvCell).join(","));
  rep.attentionItems.forEach((item) => {
    lines.push([item.category, item.hospitalCode, item.patientName, item.phone, item.statusLabel, formatDateTime(item.dueAt), item.notes].map(csvCell).join(","));
  });

  const csvContent = "\uFEFF" + lines.join("\r\n");
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `santasa-crm-${rep.period}-${rep.scope}-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  notify("CSV report exported.", "success");
}

export function printReport(report) {
  const rep = report || computeHospitalReport({ period: _state.reportPeriod, scope: _state.reportScope });
  const rowsHtml = rep.byHospital
    .map(
      (h) => `
      <tr>
        <td><strong>${escapeHtml(h.code)}</strong> — ${escapeHtml(h.name)}</td>
        <td>${h.incoming}</td>
        <td>${h.outgoing}</td>
        <td>${h.missedCalls}</td>
        <td>${h.followupStageCount}</td>
        <td>${h.followupsTaken}</td>
        <td>${h.newLeads}</td>
      </tr>`
    )
    .join("");

  const attentionHtml = rep.attentionItems.length
    ? rep.attentionItems
        .map(
          (i) => `
        <tr>
          <td>${escapeHtml(i.category)}</td>
          <td>${escapeHtml(i.hospitalCode)}</td>
          <td>${escapeHtml(i.patientName)}</td>
          <td>${escapeHtml(i.phone)}</td>
          <td>${escapeHtml(i.statusLabel)}</td>
          <td>${escapeHtml(formatDateTime(i.dueAt))}</td>
        </tr>`
        )
        .join("")
    : `<tr><td colspan="6" style="text-align:center;">No unresolved missed calls or overdue followups.</td></tr>`;

  const html = `<!DOCTYPE html>
  <html><head><title>Santasa CRM ${escapeHtml(rep.period.toUpperCase())} Report</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; color: #0f172a; padding: 24px; }
    h1 { font-size: 20px; margin: 0 0 4px; }
    .meta { font-size: 12px; color: #475569; margin-bottom: 18px; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 22px; font-size: 12.5px; }
    th, td { border: 1px solid #cbd5e1; padding: 7px 10px; text-align: left; }
    th { background: #f1f5f9; font-weight: 700; }
    .tot { background: #f8fafc; font-weight: 700; }
  </style></head>
  <body>
    <h1>Santasa Network — ${escapeHtml(rep.period.toUpperCase())} Operations Report</h1>
    <div class="meta">Scope: ${escapeHtml(rep.scope)} | Period: ${escapeHtml(formatDateTime(rep.startIso))} to ${escapeHtml(formatDateTime(rep.endIso))}</div>
    <table>
      <thead><tr><th>Hospital</th><th>Incoming</th><th>Outgoing</th><th>Missed Calls</th><th>Followup Stage</th><th>Followups Taken</th><th>New Leads</th></tr></thead>
      <tbody>
        ${rowsHtml}
        <tr class="tot"><td>Consolidated Total</td><td>${rep.totals.incoming}</td><td>${rep.totals.outgoing}</td><td>${rep.totals.missedCalls}</td><td>${rep.totals.followupStageCount}</td><td>${rep.totals.followupsTaken}</td><td>${rep.totals.newLeads}</td></tr>
      </tbody>
    </table>
    <h2 style="font-size:15px;margin:0 0 8px;">Numbers Needing Attention (${rep.attentionItems.length})</h2>
    <table>
      <thead><tr><th>Category</th><th>Hospital</th><th>Patient</th><th>Phone</th><th>Status</th><th>Time</th></tr></thead>
      <tbody>${attentionHtml}</tbody>
    </table>
    <script>window.onload = () => { window.print(); };</script>
  </body></html>`;

  const w = window.open("", "_blank", "width=960,height=760");
  if (!w) {
    notify("Popup blocked — please allow popups to print.", "error");
    return;
  }
  w.document.open();
  w.document.write(html);
  w.document.close();
}

// ── UI Rendering: Report Generator ───────────────────────────────────────────
function renderReportsMarkup(report) {
  const hospOptions = [
    `<option value="ALL" ${_state.reportScope === "ALL" ? "selected" : ""}>All 4 Hospitals</option>`,
    ...HOSPITAL_CODES.map(
      (c) => `<option value="${c}" ${_state.reportScope === c ? "selected" : ""}>${c} — ${escapeHtml(HOSPITALS[c].name)}</option>`
    ),
  ].join("");

  const hospitalRows = report.byHospital
    .map(
      (h) => `
      <tr>
        <td><span class="tenant-pill ${h.badgeClass}">${h.code}</span> <strong>${escapeHtml(h.name)}</strong></td>
        <td><strong>${h.incoming}</strong></td>
        <td><strong>${h.outgoing}</strong></td>
        <td><span class="badge-pill ${h.missedCalls > 0 ? "invalid" : "completed"}">${h.missedCalls}</span></td>
        <td><span class="badge-pill in-progress">${h.followupStageCount}</span></td>
        <td><span class="badge-pill converted">${h.followupsTaken}</span></td>
        <td>${h.newLeads}</td>
      </tr>`
    )
    .join("");

  const attentionRows = report.attentionItems.length
    ? report.attentionItems
        .slice(0, 100)
        .map((item, idx) => {
          const meta = getHospitalMeta(item.hospitalCode);
          return `
          <tr>
            <td><span class="badge-pill ${item.category === "Missed Call" ? "invalid" : "in-progress"}">${escapeHtml(item.category)}</span></td>
            <td><span class="tenant-pill ${meta.badgeClass}">${meta.code}</span></td>
            <td style="font-weight:600;">${escapeHtml(item.patientName)}</td>
            <td style="font-family:monospace;font-weight:600;">${escapeHtml(item.phone || "—")}</td>
            <td style="font-size:12px;color:#64748b;">${escapeHtml(formatDateTime(item.dueAt))}</td>
            <td>
              <div style="display:flex;gap:5px;flex-wrap:wrap;">
                <button class="sar-btn sar-btn-sm sar-btn-dial sar-act-dial" data-idx="${idx}" title="Dial ${escapeHtml(item.phone)}">📞 Dial</button>
                <button class="sar-btn sar-btn-sm sar-btn-wa sar-act-wa" data-idx="${idx}" title="Personal WhatsApp">💬 WhatsApp</button>
                <button class="sar-btn sar-btn-sm sar-act-lead" data-idx="${idx}" title="Open Lead">👤 Open Lead</button>
              </div>
            </td>
          </tr>`;
        })
        .join("")
    : `<tr><td colspan="6" class="sar-attention-empty">✅ All caught up — no unresolved missed calls or overdue followups.</td></tr>`;

  return `
    <div class="sar-wrap">
      <div class="sar-toolbar">
        <div class="sar-btn-group" role="tablist" aria-label="Report Period">
          <button class="sar-tab-btn ${_state.reportPeriod === "daily" ? "active" : ""}" data-sar-period="daily">Daily (Today)</button>
          <button class="sar-tab-btn ${_state.reportPeriod === "weekly" ? "active" : ""}" data-sar-period="weekly">Weekly (7d)</button>
          <button class="sar-tab-btn ${_state.reportPeriod === "monthly" ? "active" : ""}" data-sar-period="monthly">Monthly (30d)</button>
        </div>
        <div class="sar-controls">
          <select id="sarReportScopeSelect" class="hummatic-select" style="width:210px;">${hospOptions}</select>
          <button id="sarBtnExportCsv" class="sar-btn">⬇ Export CSV</button>
          <button id="sarBtnPrintReport" class="sar-btn sar-btn-primary">🖨 Print</button>
        </div>
      </div>

      <div class="sar-kpi-grid">
        <div class="sar-kpi-card in"><div class="sar-kpi-label">Incoming Calls</div><div class="sar-kpi-val">${report.totals.incoming}</div><div class="sar-kpi-sub">${report.period.toUpperCase()}</div></div>
        <div class="sar-kpi-card out"><div class="sar-kpi-label">Outgoing Calls</div><div class="sar-kpi-val">${report.totals.outgoing}</div><div class="sar-kpi-sub">${report.period.toUpperCase()}</div></div>
        <div class="sar-kpi-card miss"><div class="sar-kpi-label">Missed Calls</div><div class="sar-kpi-val">${report.totals.missedCalls}</div><div class="sar-kpi-sub">Pending callback</div></div>
        <div class="sar-kpi-card fup"><div class="sar-kpi-label">Followup Stage</div><div class="sar-kpi-val">${report.totals.followupStageCount}</div><div class="sar-kpi-sub">Leads &amp; pending reminders</div></div>
        <div class="sar-kpi-card done"><div class="sar-kpi-label">Followups Taken</div><div class="sar-kpi-val">${report.totals.followupsTaken}</div><div class="sar-kpi-sub">Callback Done / Completed</div></div>
      </div>

      <div class="content-card">
        <div class="section-heading-teal"><span class="teal-bar"></span><h2>Hospital Breakdown (${escapeHtml(report.period.toUpperCase())})</h2></div>
        <div class="table-responsive">
          <table class="hummatic-table">
            <thead>
              <tr><th>Hospital</th><th>Incoming</th><th>Outgoing</th><th>Missed Calls</th><th>Followup Stage</th><th>Followups Taken</th><th>New Leads</th></tr>
            </thead>
            <tbody>${hospitalRows}</tbody>
          </table>
        </div>
      </div>

      <div class="content-card">
        <div class="section-heading-teal"><span class="teal-bar"></span><h2>Numbers Needing Attention (${report.attentionItems.length})</h2></div>
        <div class="table-responsive">
          <table class="hummatic-table">
            <thead>
              <tr><th>Issue</th><th>Branch</th><th>Patient</th><th>Phone</th><th>Time</th><th>1-Click Actions</th></tr>
            </thead>
            <tbody>${attentionRows}</tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

function bindReportEvents(root, report) {
  root.querySelectorAll("[data-sar-period]").forEach((btn) => {
    btn.addEventListener("click", () => {
      _state.reportPeriod = btn.getAttribute("data-sar-period") || "daily";
      renderAdminReports(root);
    });
  });

  const scopeSel = root.querySelector("#sarReportScopeSelect");
  if (scopeSel) {
    scopeSel.addEventListener("change", () => {
      _state.reportScope = scopeSel.value || "ALL";
      renderAdminReports(root);
    });
  }

  root.querySelector("#sarBtnExportCsv")?.addEventListener("click", () => exportReportCsv(report));
  root.querySelector("#sarBtnPrintReport")?.addEventListener("click", () => printReport(report));

  root.querySelectorAll(".sar-act-dial").forEach((btn) => {
    btn.addEventListener("click", () => {
      const item = report.attentionItems[Number(btn.getAttribute("data-idx"))];
      if (item) dialNumber(item.phone);
    });
  });
  root.querySelectorAll(".sar-act-wa").forEach((btn) => {
    btn.addEventListener("click", () => {
      const item = report.attentionItems[Number(btn.getAttribute("data-idx"))];
      if (item) triggerWhatsApp(item);
    });
  });
  root.querySelectorAll(".sar-act-lead").forEach((btn) => {
    btn.addEventListener("click", () => {
      const item = report.attentionItems[Number(btn.getAttribute("data-idx"))];
      if (item) triggerOpenLead(item);
    });
  });
}

export async function renderAdminReports(containerEl, options = {}) {
  injectStyles();
  const root =
    typeof containerEl === "string"
      ? document.querySelector(containerEl)
      : containerEl || document.getElementById("adminReportsContainer");
  if (!root) return null;

  if (options.period) _state.reportPeriod = options.period;
  if (options.scope) _state.reportScope = options.scope;

  await fetchAdminControlCenterData({ force: Boolean(options.force) });
  const report = computeHospitalReport({
    period: _state.reportPeriod,
    scope: _state.reportScope,
  });
  root.innerHTML = renderReportsMarkup(report);
  bindReportEvents(root, report);
  return report;
}

// ── UI Rendering: Single-Screen Unified Admin Control Center ─────────────────
function filterByScopeAndSearch(items, getPhoneOrText) {
  return items.filter((item) => {
    if (_state.unifiedScope !== "ALL" && resolveHospitalCode(item) !== _state.unifiedScope) {
      return false;
    }
    if (_state.unifiedSearch) {
      const q = _state.unifiedSearch.toLowerCase();
      const hay = getPhoneOrText(item).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function getDeviceDisplayName(hb) {
  if (!hb) return "Executive Phone";
  const emailLow = String(hb.executive_email || "").trim().toLowerCase();
  if (emailLow) {
    const matched = (Array.isArray(_state.data?.staff) ? _state.data.staff : []).find(
      (s) => String(s.email || "").trim().toLowerCase() === emailLow
    );
    if (matched?.full_name) return String(matched.full_name).trim();
  }
  return hb.desk_label || hb.device_id || "Executive Phone";
}

function getUnifiedDeviceHeartbeat(deviceId = _state.unifiedDevice) {
  if (!deviceId || deviceId === "ALL") return null;
  const hbs = Array.isArray(_state.data?.deviceHeartbeats) ? _state.data.deviceHeartbeats : [];
  return hbs.find((hb) => hb.device_id === deviceId) || null;
}

function callMatchesUnifiedDevice(call, deviceId = _state.unifiedDevice) {
  if (!deviceId || deviceId === "ALL") return true;
  if (!call) return false;
  const cDev = String(
    call.device_id || call.provider_metadata?.device_id || call.raw_metadata?.device_id || call.metadata?.device_id || ""
  ).trim();
  if (cDev && cDev === deviceId) return true;
  const hb = getUnifiedDeviceHeartbeat(deviceId);
  const targetDesk = String(hb?.desk_label || "").trim().toLowerCase();
  if (targetDesk) {
    const callDesk = extractDeskLabel(call).toLowerCase();
    if (callDesk && callDesk === targetDesk) return true;
  }
  return false;
}

function getDeviceCallPhoneSet(deviceId = _state.unifiedDevice) {
  const phones = new Set();
  if (!deviceId || deviceId === "ALL") return phones;
  const calls = Array.isArray(_state.data?.calls) ? _state.data.calls : [];
  for (const c of calls) {
    if (!callMatchesUnifiedDevice(c, deviceId)) continue;
    const p10 = normalizePhone10(c.phone_number);
    if (p10) phones.add(p10);
  }
  return phones;
}

function leadMatchesUnifiedDevice(lead, deviceId = _state.unifiedDevice, phoneSet = null) {
  if (!deviceId || deviceId === "ALL") return true;
  if (!lead) return false;
  const p10 = normalizePhone10(lead.primary_phone || lead.normalized_phone || lead.phone || "");
  const set = phoneSet || getDeviceCallPhoneSet(deviceId);
  if (p10 && set.has(p10)) return true;
  const hb = getUnifiedDeviceHeartbeat(deviceId);
  const email = String(hb?.executive_email || "").trim().toLowerCase();
  const desk = String(hb?.desk_label || "").trim().toLowerCase();
  const assigned = String(lead.assigned_to_email || "").toLowerCase();
  const notes = String(lead.notes || "").toLowerCase();
  if (email && (assigned.includes(email) || notes.includes(email))) return true;
  if (desk && notes.includes(desk)) return true;
  return false;
}

function getFilteredUnifiedComplaints() {
  const deviceId = _state.unifiedDevice || "ALL";
  const allHbs = Array.isArray(_state.data?.deviceHeartbeats) ? _state.data.deviceHeartbeats : [];
  const allCalls = Array.isArray(_state.data?.calls) ? _state.data.calls : [];
  const heartbeats = deviceId === "ALL" ? allHbs : allHbs.filter((hb) => hb.device_id === deviceId);
  const calls = deviceId === "ALL" ? allCalls : allCalls.filter((c) => callMatchesUnifiedDevice(c, deviceId));
  return computeAdminComplaints({
    heartbeats,
    calls,
    scope: _state.unifiedScope,
    search: _state.unifiedSearch,
  });
}

// Pure-JS STORE ZIP builder + Single/Bulk Recording Download helpers
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBlob(files) {
  const enc = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const data = f.data;
    const crc = crc32(data);

    const lh = new ArrayBuffer(30 + nameBytes.length);
    const lv = new DataView(lh);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x5421, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    new Uint8Array(lh, 30).set(nameBytes);

    localParts.push(new Uint8Array(lh), data);

    const ch = new ArrayBuffer(46 + nameBytes.length);
    const cv = new DataView(ch);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5421, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    new Uint8Array(ch, 46).set(nameBytes);

    centralParts.push(new Uint8Array(ch));
    offset += 30 + nameBytes.length + data.length;
  }

  let centralSize = 0;
  for (const c of centralParts) centralSize += c.length;
  const eocd = new ArrayBuffer(22);
  const ev = new DataView(eocd);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, new Uint8Array(eocd)], { type: "application/zip" });
}

function makeRecordingFilename(c, idx) {
  const meta = getHospitalMeta(c);
  const phone = (c.phone_number || "unknown").replace(/[^0-9]/g, "") || "unknown";
  const ts = (c.started_at || c.created_at || "").slice(0, 19).replace(/[:T]/g, "-") || String(idx + 1);
  const extMatch = (c.recording_url || "").match(/\.([a-zA-Z0-9]+)(?:\?|$)/);
  const ext = extMatch ? extMatch[1] : "m4a";
  return `${meta.code}_${phone}_${ts}.${ext}`;
}

async function downloadSingleRecording(c, idx = 0) {
  if (!c?.recording_url) return;
  try {
    const res = await fetch(c.recording_url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = makeRecordingFilename(c, idx);
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (err) {
    toast(`Download failed: ${err.message}`, "error");
  }
}

async function downloadBulkRecordingsZip(callsList, scopeLabel = "ALL", statusEl = null) {
  const valid = (callsList || []).filter((c) => Boolean(c.recording_url));
  if (!valid.length) {
    toast("No call recordings selected or available.", "error");
    return;
  }
  const files = [];
  let done = 0;
  const BATCH = 5;
  for (let i = 0; i < valid.length; i += BATCH) {
    const chunk = valid.slice(i, i + BATCH);
    const results = await Promise.all(
      chunk.map(async (c, offset) => {
        try {
          const r = await fetch(c.recording_url);
          if (!r.ok) return null;
          const buf = await r.arrayBuffer();
          return { name: makeRecordingFilename(c, i + offset), data: new Uint8Array(buf) };
        } catch {
          return null;
        }
      })
    );
    for (const item of results) if (item) files.push(item);
    done += chunk.length;
    if (statusEl) statusEl.textContent = `Fetching ${done}/${valid.length} recordings...`;
  }
  if (!files.length) {
    if (statusEl) statusEl.textContent = "";
    toast("Could not fetch recording files for ZIP.", "error");
    return;
  }
  const zipBlob = buildZipBlob(files);
  const url = URL.createObjectURL(zipBlob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${scopeLabel}_Recordings_${new Date().toISOString().slice(0, 10)}.zip`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  if (statusEl) statusEl.textContent = `Downloaded ${files.length} recordings (.zip)`;
  toast(`Downloaded ${files.length} call recordings as ZIP.`, "success");
}

function renderUnifiedCallsPanel(recordingsOnly = false) {
  let rows = filterByScopeAndSearch(
    _state.data.calls.filter((c) => callMatchesUnifiedDevice(c)),
    (c) => `${c.patient_name || ""} ${c.phone_number || ""} ${c.status || ""}`
  );
  if (recordingsOnly) {
    rows = rows.filter((c) => Boolean(c.recording_url));
  }
  if (!rows.length) {
    return `<div class="content-card"><p style="text-align:center;color:#64748b;padding:1.5rem;">No ${recordingsOnly ? "call recordings" : "calls"} match the current filter.</p></div>`;
  }
  const displayed = rows.slice(0, 100);
  const recRows = displayed.filter((c) => Boolean(c.recording_url));
  const trs = displayed
    .map((c, idx) => {
      const meta = getHospitalMeta(c);
      const inc = isIncomingCall(c);
      const desk = extractDeskLabel(c) || "Unassigned Desk";
      const devId = String(c.device_id || c.provider_metadata?.device_id || "").trim();
      const audioHtml = c.recording_url
        ? `<div style="display:flex;align-items:center;gap:6px;"><audio class="sar-audio-player" controls preload="none" src="${escapeHtml(c.recording_url)}" style="height:30px;width:190px;"></audio><button class="sar-btn sar-btn-sm sar-u-dl" data-idx="${idx}" data-kind="${recordingsOnly ? "rec" : "call"}" title="Download Recording">⬇</button></div>`
        : `<span style="font-size:11px;color:#94a3b8;">No recording</span>`;
      const chkCell = recordingsOnly
        ? `<td><input type="checkbox" class="sar-rec-chk" data-idx="${idx}" /></td>`
        : "";
      return `
      <tr>
        ${chkCell}
        <td style="font-size:12px;color:#64748b;">${escapeHtml(formatDateTime(c.started_at || c.created_at))}</td>
        <td><span class="tenant-pill ${meta.badgeClass}">${meta.code}</span></td>
        <td><div class="pt-device-chip"><span class="pt-device-desk">${escapeHtml(desk)}</span>${devId ? `<span class="pt-device-id">${escapeHtml(devId.slice(0, 10))}</span>` : ""}</div></td>
        <td style="font-weight:600;">${escapeHtml(c.patient_name || "Direct Line")}</td>
        <td style="font-family:monospace;">${escapeHtml(c.phone_number || "—")}</td>
        <td><span class="badge-pill ${inc ? "incoming" : "outgoing"}">${inc ? "Incoming" : "Outgoing"}</span></td>
        <td>${c.duration || 0}s</td>
        <td><span class="badge-pill ${isPendingMissedCall(c.status) ? "invalid" : isCallbackStatus(c.status) ? "converted" : "completed"}">${escapeHtml(c.status || "Completed")}</span></td>
        <td>${audioHtml}</td>
        <td>
          <div style="display:flex;gap:4px;">
            <button class="sar-btn sar-btn-sm sar-btn-dial sar-u-dial" data-phone="${escapeHtml(c.phone_number || "")}">📞</button>
            <button class="sar-btn sar-btn-sm sar-btn-wa sar-u-wa" data-idx="${idx}" data-kind="${recordingsOnly ? "rec" : "call"}">💬</button>
            <button class="sar-btn sar-btn-sm sar-u-lead" data-lead="${escapeHtml(c.lead_id || "")}" data-phone="${escapeHtml(c.phone_number || "")}">👤</button>
          </div>
        </td>
      </tr>`;
    })
    .join("");

  const bulkBar = recRows.length
    ? `<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;">
        ${recordingsOnly ? `<button class="sar-btn sar-btn-sm" id="sarBulkDlSelectedBtn">⬇ Download Selected (.zip)</button>` : ""}
        <button class="sar-btn sar-btn-sm sar-btn-primary" id="sarBulkDlAllBtn">📦 Bulk Download All (${recRows.length}) (.zip)</button>
        <span id="sarBulkDlStatus" style="font-size:12px;color:#0f766e;font-weight:600;"></span>
      </div>`
    : "";

  const footerHtml = rows.length > displayed.length
    ? `<div style="padding:10px 12px;text-align:center;font-size:12px;color:#64748b;border-top:1px solid #e2e8f0;">Showing latest ${displayed.length} of ${rows.length} ${recordingsOnly ? "recordings" : "calls"} — use Search or Mobile filter to narrow</div>`
    : "";

  return `
    <div class="content-card">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:0.75rem;">
        <div class="section-heading-teal" style="margin-bottom:0;"><span class="teal-bar"></span><h2>${recordingsOnly ? "Call Recordings" : "All Network Calls"} (${rows.length})</h2></div>
        ${bulkBar}
      </div>
      <div class="table-responsive">
        <table class="hummatic-table">
          <thead><tr>${recordingsOnly ? `<th><input type="checkbox" id="sarRecSelectAll" title="Select All" /></th>` : ""}<th>Time</th><th>Branch</th><th>Executive Phone</th><th>Patient</th><th>Phone</th><th>Direction</th><th>Duration</th><th>Status</th><th>Audio</th><th>Actions</th></tr></thead>
          <tbody>${trs}</tbody>
        </table>
      </div>
      ${footerHtml}
    </div>`;
}

function normalizePhone10(phone) {
  const d = String(phone || "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : d;
}

function renderUnifiedLeadsPanel() {
  const phoneSet = getDeviceCallPhoneSet();
  const rows = filterByScopeAndSearch(
    _state.data.leads.filter((l) => leadMatchesUnifiedDevice(l, _state.unifiedDevice, phoneSet)),
    (l) => `${l.patient_name || ""} ${l.primary_phone || ""} ${l.treatment || ""} ${l.lead_status || ""}`
  );
  if (!rows.length) {
    return `<div class="content-card"><p style="text-align:center;color:#64748b;padding:1.5rem;">No leads match the current filter.</p></div>`;
  }
  const callsByLeadOrPhone = new Map();
  for (const c of _state.data.calls) {
    if (!c.recording_url) continue;
    if (c.lead_id && !callsByLeadOrPhone.has(`id:${c.lead_id}`)) callsByLeadOrPhone.set(`id:${c.lead_id}`, c.recording_url);
    const p10 = normalizePhone10(c.phone_number);
    if (p10 && !callsByLeadOrPhone.has(`p:${p10}`)) callsByLeadOrPhone.set(`p:${p10}`, c.recording_url);
  }
  const displayed = rows.slice(0, 100);
  const trs = displayed
    .map((l) => {
      const meta = getHospitalMeta(l);
      const phone = l.primary_phone || l.normalized_phone || "";
      const recUrl = l.recording_url || callsByLeadOrPhone.get(`id:${l.id}`) || callsByLeadOrPhone.get(`p:${normalizePhone10(phone)}`) || "";
      const audioHtml = recUrl
        ? `<audio class="sar-audio-player" controls preload="none" src="${escapeHtml(recUrl)}" style="height:28px;width:175px;"></audio>`
        : `<span style="font-size:11px;color:#94a3b8;">—</span>`;
      return `
      <tr>
        <td style="font-size:12px;color:#64748b;">${escapeHtml(formatDateTime(l.updated_at || l.created_at))}</td>
        <td><span class="tenant-pill ${meta.badgeClass}">${meta.code}</span></td>
        <td style="font-weight:600;">${escapeHtml(l.patient_name || "Patient")}</td>
        <td style="font-family:monospace;">${escapeHtml(phone || "—")}</td>
        <td>${escapeHtml(l.treatment || "—")}</td>
        <td><span class="badge-pill in-progress">${escapeHtml(l.lead_status || "New")}</span></td>
        <td>${audioHtml}</td>
        <td>
          <div style="display:flex;gap:4px;">
            <button class="sar-btn sar-btn-sm sar-btn-dial sar-u-dial" data-phone="${escapeHtml(phone)}">📞</button>
            <button class="sar-btn sar-btn-sm sar-btn-wa sar-u-wa-lead" data-lead="${escapeHtml(l.id)}">💬</button>
            <button class="sar-btn sar-btn-sm sar-u-lead" data-lead="${escapeHtml(l.id)}" data-phone="${escapeHtml(phone)}">Open</button>
          </div>
        </td>
      </tr>`;
    })
    .join("");

  const footerHtml = rows.length > displayed.length
    ? `<div style="padding:10px 12px;text-align:center;font-size:12px;color:#64748b;border-top:1px solid #e2e8f0;">Showing latest ${displayed.length} of ${rows.length} leads — use Search or Mobile filter to narrow</div>`
    : "";

  return `
    <div class="content-card">
      <div class="section-heading-teal"><span class="teal-bar"></span><h2>All Network Leads (${rows.length})</h2></div>
      <div class="table-responsive">
        <table class="hummatic-table">
          <thead><tr><th>Updated</th><th>Branch</th><th>Patient</th><th>Phone</th><th>Treatment</th><th>Status</th><th>Latest Recording</th><th>Actions</th></tr></thead>
          <tbody>${trs}</tbody>
        </table>
      </div>
      ${footerHtml}
    </div>`;
}

function renderUnifiedFollowupsPanel() {
  const rows = filterByScopeAndSearch(_state.data.followups, (f) => `${f.leads?.patient_name || f.patient_name || ""} ${f.leads?.primary_phone || f.phone || ""} ${f.notes || ""}`);
  if (!rows.length) {
    return `<div class="content-card"><p style="text-align:center;color:#64748b;padding:1.5rem;">No followups found.</p></div>`;
  }
  const displayed = rows.slice(0, 100);
  const trs = displayed
    .map((f) => {
      const meta = getHospitalMeta(f);
      const phone = f.leads?.primary_phone || f.phone || "";
      const name = f.leads?.patient_name || f.patient_name || "Patient";
      return `
      <tr>
        <td style="font-size:12px;color:#64748b;">${escapeHtml(formatDateTime(f.scheduled_at || f.created_at))}</td>
        <td><span class="tenant-pill ${meta.badgeClass}">${meta.code}</span></td>
        <td style="font-weight:600;">${escapeHtml(name)}</td>
        <td style="font-family:monospace;">${escapeHtml(phone || "—")}</td>
        <td><span class="badge-pill in-progress">${escapeHtml(f.status || "Scheduled")}</span></td>
        <td style="font-size:12px;">${escapeHtml(f.notes || "—")}</td>
        <td>
          <div style="display:flex;gap:4px;">
            <button class="sar-btn sar-btn-sm sar-btn-dial sar-u-dial" data-phone="${escapeHtml(phone)}">📞</button>
            <button class="sar-btn sar-btn-sm sar-u-lead" data-lead="${escapeHtml(f.lead_id || "")}" data-phone="${escapeHtml(phone)}">Open</button>
          </div>
        </td>
      </tr>`;
    })
    .join("");

  const footerHtml = rows.length > displayed.length
    ? `<div style="padding:10px 12px;text-align:center;font-size:12px;color:#64748b;border-top:1px solid #e2e8f0;">Showing latest ${displayed.length} of ${rows.length} followups — use Search or Mobile filter to narrow</div>`
    : "";

  return `
    <div class="content-card">
      <div class="section-heading-teal"><span class="teal-bar"></span><h2>All Network Followups (${rows.length})</h2></div>
      <div class="table-responsive">
        <table class="hummatic-table">
          <thead><tr><th>Scheduled</th><th>Branch</th><th>Patient</th><th>Phone</th><th>Status</th><th>Notes</th><th>Actions</th></tr></thead>
          <tbody>${trs}</tbody>
        </table>
      </div>
      ${footerHtml}
    </div>`;
}

function renderUnifiedRemindersPanel() {
  const rows = filterByScopeAndSearch(_state.data.reminders, (r) => `${r.patient_name || ""} ${r.phone_number || ""} ${r.reminder_type || ""} ${r.status || ""}`);
  if (!rows.length) {
    return `<div class="content-card"><p style="text-align:center;color:#64748b;padding:1.5rem;">No reminders found across selected hospitals.</p></div>`;
  }
  const displayed = rows.slice(0, 100);
  const trs = displayed
    .map((r) => {
      const meta = getHospitalMeta(r);
      const badgeCls = r.status === "completed" ? "converted" : r.reminder_type === "missed_call" ? "invalid" : "in-progress";
      return `
      <tr>
        <td style="font-size:12px;color:#64748b;">${escapeHtml(formatDateTime(r.due_at || r.created_at))}</td>
        <td><span class="tenant-pill ${meta.badgeClass}">${meta.code}</span></td>
        <td><span class="badge-pill ${badgeCls}">${escapeHtml(r.reminder_type || "followup")}</span></td>
        <td style="font-weight:600;">${escapeHtml(r.patient_name || "Patient")}</td>
        <td style="font-family:monospace;">${escapeHtml(r.phone_number || "—")}</td>
        <td><span class="badge-pill ${r.status === "completed" ? "converted" : "in-progress"}">${escapeHtml(r.status || "pending")}</span></td>
        <td>
          <div style="display:flex;gap:4px;">
            <button class="sar-btn sar-btn-sm sar-btn-dial sar-u-dial" data-phone="${escapeHtml(r.phone_number || "")}">📞</button>
            <button class="sar-btn sar-btn-sm sar-btn-wa sar-u-wa-rem" data-rem="${escapeHtml(r.id)}">💬</button>
            <button class="sar-btn sar-btn-sm sar-u-lead" data-lead="${escapeHtml(r.lead_id || "")}" data-phone="${escapeHtml(r.phone_number || "")}">Open</button>
          </div>
        </td>
      </tr>`;
    })
    .join("");

  const footerHtml = rows.length > displayed.length
    ? `<div style="padding:10px 12px;text-align:center;font-size:12px;color:#64748b;border-top:1px solid #e2e8f0;">Showing latest ${displayed.length} of ${rows.length} reminders — use Search or Mobile filter to narrow</div>`
    : "";

  return `
    <div class="content-card">
      <div class="section-heading-teal"><span class="teal-bar"></span><h2>All Network Reminders (${rows.length})</h2></div>
      <div class="table-responsive">
        <table class="hummatic-table">
          <thead><tr><th>Due / Created</th><th>Branch</th><th>Type</th><th>Patient</th><th>Phone</th><th>Status</th><th>Actions</th></tr></thead>
          <tbody>${trs}</tbody>
        </table>
      </div>
      ${footerHtml}
    </div>`;
}

function extractDeskLabel(row) {
  if (!row) return "";
  const direct = String(row.desk_label || row.provider_metadata?.desk_label || "").trim();
  if (direct) return direct;
  const notes = String(row.provider_metadata?.notes || row.notes || "").trim();
  const m = notes.match(/^Desk:\s*(.+)$/i);
  return m ? m[1].trim() : "";
}

function getPhoneKey(row) {
  if (!row) return null;
  const hCode = resolveHospitalCode(row);
  const devId = String(row.device_id || row.provider_metadata?.device_id || "").trim();
  const desk = extractDeskLabel(row);
  if (!devId && !desk) return null;
  return `${hCode}::${devId || `desk:${desk.toLowerCase()}`}`;
}

function collectDistinctPhones(calls = [], messages = [], scope = "ALL") {
  const map = new Map();
  const deskToKey = new Map();
  const ingest = (row) => {
    const hCode = resolveHospitalCode(row);
    if (scope !== "ALL" && hCode !== scope) return;
    const devId = String(row.device_id || row.provider_metadata?.device_id || "").trim();
    const desk = extractDeskLabel(row);
    if (!devId && !desk) return;
    const deskKey = desk ? `${hCode}::desk:${desk.toLowerCase()}` : null;
    let key = devId ? `${hCode}::${devId}` : deskKey;
    if (!devId && deskKey && deskToKey.has(deskKey)) {
      key = deskToKey.get(deskKey);
    }
    if (devId && deskKey && !deskToKey.has(deskKey)) {
      deskToKey.set(deskKey, key);
    }
    const email = String(row.executive_email || "").trim();
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        key,
        hospitalCode: hCode,
        deviceId: devId,
        deskLabel: desk,
        executiveEmail: email,
      });
    } else {
      if (!existing.deviceId && devId) existing.deviceId = devId;
      if (!existing.deskLabel && desk) existing.deskLabel = desk;
      if (!existing.executiveEmail && email) existing.executiveEmail = email;
    }
  };
  for (const m of messages) ingest(m);
  for (const c of calls) ingest(c);

  return Array.from(map.values())
    .map((p) => {
      const shortDev = p.deviceId ? p.deviceId.slice(0, 8) : "";
      const namePart = p.deskLabel || (p.deviceId ? `Device ${shortDev}` : "Phone");
      const idSuffix = p.deskLabel && shortDev ? ` · ${shortDev}` : "";
      return {
        ...p,
        label: `${p.hospitalCode} — ${namePart}${idSuffix}`,
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label));
}

function renderPhoneTrackerPanel() {
  const phones = collectDistinctPhones(_state.data.calls, _state.data.deviceMessages, _state.unifiedScope);
  if (_state.phoneTrackerDevice !== "ALL" && !phones.some((p) => p.key === _state.phoneTrackerDevice)) {
    _state.phoneTrackerDevice = "ALL";
  }

  const selectedPhone = phones.find((p) => p.key === _state.phoneTrackerDevice) || null;
  const matchesDevice = (row) => {
    if (_state.phoneTrackerDevice === "ALL" || !selectedPhone) return true;
    const hCode = resolveHospitalCode(row);
    if (hCode !== selectedPhone.hospitalCode) return false;
    const devId = String(row.device_id || row.provider_metadata?.device_id || "").trim();
    if (devId && selectedPhone.deviceId) return devId === selectedPhone.deviceId;
    const desk = extractDeskLabel(row);
    if (desk && selectedPhone.deskLabel) {
      return desk.toLowerCase() === selectedPhone.deskLabel.toLowerCase();
    }
    return getPhoneKey(row) === _state.phoneTrackerDevice;
  };

  const scopedCalls = filterByScopeAndSearch(
    _state.data.calls,
    (c) => `${c.patient_name || ""} ${c.phone_number || ""} ${c.status || ""} ${c.desk_label || ""} ${c.device_id || ""}`
  ).filter(matchesDevice);

  const scopedMessages = filterByScopeAndSearch(
    _state.data.deviceMessages,
    (m) =>
      `${m.sender_name || ""} ${m.sender_contact || ""} ${m.normalized_phone || ""} ${m.subject || ""} ${m.message_preview || ""} ${m.desk_label || ""} ${m.device_id || ""} ${m.reply_status || ""}`
  ).filter(matchesDevice);

  // Compute 4 channel KPIs for the selected Hospital / Phone
  const callStats = {
    total: scopedCalls.length,
    incoming: scopedCalls.filter(isIncomingCall).length,
    outgoing: scopedCalls.filter(isOutgoingCall).length,
    missed: scopedCalls.filter((c) => isPendingMissedCall(c.status)).length,
  };

  const calcMsgStats = (ch) => {
    const list = scopedMessages.filter((m) => (m.channel || "").toLowerCase() === ch);
    const incoming = list.filter((m) => (m.direction || "").toLowerCase() === "incoming");
    const outgoing = list.filter((m) => (m.direction || "").toLowerCase() === "outgoing" || m.reply_status === "sent");
    const replied = incoming.filter((m) => m.reply_status === "replied").length;
    const noReply = incoming.filter((m) => m.reply_status === "no_reply").length;
    return {
      total: list.length,
      received: incoming.length,
      sent: outgoing.length,
      replied,
      noReply,
      rows: list,
    };
  };

  const smsStats = calcMsgStats("sms");
  const waStats = calcMsgStats("whatsapp");
  const mailStats = calcMsgStats("email");

  const hospOpts = [
    `<option value="ALL" ${_state.unifiedScope === "ALL" ? "selected" : ""}>All 4 Hospitals</option>`,
    ...HOSPITAL_CODES.map(
      (c) => `<option value="${c}" ${_state.unifiedScope === c ? "selected" : ""}>${c} — ${escapeHtml(HOSPITALS[c].name)}</option>`
    ),
  ].join("");

  const phoneOpts = [
    `<option value="ALL" ${_state.phoneTrackerDevice === "ALL" ? "selected" : ""}>All Phones (${phones.length})</option>`,
    ...phones.map(
      (p) => `<option value="${escapeHtml(p.key)}" ${_state.phoneTrackerDevice === p.key ? "selected" : ""}>${escapeHtml(p.label)}</option>`
    ),
  ].join("");

  const activeChan = _state.phoneTrackerChannel || "calls";

  const kpiCardsHtml = `
    <div class="pt-kpi-grid">
      <div class="pt-kpi-card calls ${activeChan === "calls" ? "active" : ""}" data-pt-chan="calls" title="View Calls">
        <div class="pt-kpi-title"><span>📞 Calls</span><span>${callStats.total}</span></div>
        <div class="pt-kpi-main">${callStats.total}</div>
        <div class="pt-kpi-metrics">
          <span>In: <strong>${callStats.incoming}</strong></span>
          <span>Out: <strong>${callStats.outgoing}</strong></span>
          <span class="pt-noreply-stat">Missed: <strong>${callStats.missed}</strong></span>
        </div>
      </div>
      <div class="pt-kpi-card sms ${activeChan === "sms" ? "active" : ""}" data-pt-chan="sms" title="View SMS Messages">
        <div class="pt-kpi-title"><span>💬 Messages (SMS)</span><span>${smsStats.total}</span></div>
        <div class="pt-kpi-main">${smsStats.received} <span style="font-size:12px;font-weight:600;color:#64748b;">recv</span></div>
        <div class="pt-kpi-metrics">
          <span>Sent: <strong>${smsStats.sent}</strong></span>
          <span class="pt-noreply-stat">No Reply: <strong>${smsStats.noReply}</strong></span>
        </div>
      </div>
      <div class="pt-kpi-card whatsapp ${activeChan === "whatsapp" ? "active" : ""}" data-pt-chan="whatsapp" title="View WhatsApp Messages">
        <div class="pt-kpi-title"><span>🟢 WhatsApp</span><span>${waStats.total}</span></div>
        <div class="pt-kpi-main">${waStats.received} <span style="font-size:12px;font-weight:600;color:#64748b;">recv</span></div>
        <div class="pt-kpi-metrics">
          <span>Replied: <strong>${waStats.replied}</strong></span>
          <span class="pt-noreply-stat">No Reply: <strong>${waStats.noReply}</strong></span>
        </div>
      </div>
      <div class="pt-kpi-card email ${activeChan === "email" ? "active" : ""}" data-pt-chan="email" title="View Mails">
        <div class="pt-kpi-title"><span>✉️ Mails</span><span>${mailStats.total}</span></div>
        <div class="pt-kpi-main">${mailStats.received} <span style="font-size:12px;font-weight:600;color:#64748b;">recv</span></div>
        <div class="pt-kpi-metrics">
          <span>Replied: <strong>${mailStats.replied}</strong></span>
          <span class="pt-noreply-stat">No Reply: <strong>${mailStats.noReply}</strong></span>
        </div>
      </div>
    </div>
  `;

  const subTabs = [
    { id: "calls", label: "📞 Calls", count: callStats.total, noReply: callStats.missed },
    { id: "sms", label: "💬 Messages", count: smsStats.total, noReply: smsStats.noReply },
    { id: "whatsapp", label: "🟢 WhatsApp", count: waStats.total, noReply: waStats.noReply },
    { id: "email", label: "✉️ Mails", count: mailStats.total, noReply: mailStats.noReply },
  ];

  const subTabsHtml = `
    <div class="pt-subtabs">
      ${subTabs
        .map(
          (st) => `
          <button class="pt-subtab-btn ${activeChan === st.id ? "active" : ""}" data-pt-chan="${st.id}">
            ${st.label} <span class="sar-badge-count">${st.count}</span>
            ${st.noReply > 0 ? `<span class="pt-noreply-pill">${st.noReply} pending</span>` : ""}
          </button>`
        )
        .join("")}
    </div>
  `;

  let tableContentHtml = "";
  if (activeChan === "calls") {
    if (!scopedCalls.length) {
      tableContentHtml = `<p style="text-align:center;color:#64748b;padding:1.5rem;">No calls match the selected hospital / phone filter.</p>`;
    } else {
      const trs = scopedCalls
        .slice(0, 150)
        .map((c) => {
          const meta = getHospitalMeta(c);
          const inc = isIncomingCall(c);
          const desk = c.desk_label || "Unassigned Desk";
          const devId = c.device_id || "";
          const audioHtml = c.recording_url
            ? `<audio class="sar-audio-player" controls preload="none" src="${escapeHtml(c.recording_url)}" style="height:28px;width:170px;"></audio>`
            : `<span style="font-size:11px;color:#94a3b8;">No recording</span>`;
          return `
          <tr>
            <td style="font-size:12px;color:#64748b;white-space:nowrap;">${escapeHtml(formatDateTime(c.started_at || c.created_at))}</td>
            <td><span class="tenant-pill ${meta.badgeClass}">${meta.code}</span></td>
            <td>
              <div class="pt-device-chip">
                <span class="pt-device-desk">${escapeHtml(desk)}</span>
                ${devId ? `<span class="pt-device-id" title="${escapeHtml(devId)}">${escapeHtml(devId.slice(0, 12))}</span>` : ""}
              </div>
            </td>
            <td style="font-weight:600;">${escapeHtml(c.patient_name || "Direct Line")}</td>
            <td style="font-family:monospace;">${escapeHtml(c.phone_number || "—")}</td>
            <td><span class="badge-pill ${inc ? "incoming" : "outgoing"}">${inc ? "Incoming" : "Outgoing"}</span></td>
            <td>${c.duration || 0}s</td>
            <td><span class="badge-pill ${isPendingMissedCall(c.status) ? "invalid" : isCallbackStatus(c.status) ? "converted" : "completed"}">${escapeHtml(c.status || "Completed")}</span></td>
            <td>${audioHtml}</td>
            <td>
              <div style="display:flex;gap:4px;">
                <button class="sar-btn sar-btn-sm sar-btn-dial sar-u-dial" data-phone="${escapeHtml(c.phone_number || "")}">📞</button>
                <button class="sar-btn sar-btn-sm sar-btn-wa sar-pt-wa" data-phone="${escapeHtml(c.phone_number || "")}" data-name="${escapeHtml(c.patient_name || "Patient")}" data-hosp="${meta.code}">💬</button>
                <button class="sar-btn sar-btn-sm sar-u-lead" data-lead="${escapeHtml(c.lead_id || "")}" data-phone="${escapeHtml(c.phone_number || "")}">👤</button>
              </div>
            </td>
          </tr>`;
        })
        .join("");

      tableContentHtml = `
        <div class="table-responsive">
          <table class="hummatic-table">
            <thead><tr><th>Time</th><th>Branch</th><th>Phone / Desk</th><th>Patient</th><th>Number</th><th>Direction</th><th>Duration</th><th>Status</th><th>Audio</th><th>Actions</th></tr></thead>
            <tbody>${trs}</tbody>
          </table>
        </div>`;
    }
  } else {
    const channelRows =
      activeChan === "sms" ? smsStats.rows : activeChan === "whatsapp" ? waStats.rows : mailStats.rows;
    const channelTitle =
      activeChan === "sms" ? "SMS Messages" : activeChan === "whatsapp" ? "WhatsApp Messages" : "Mails";

    if (!channelRows.length) {
      tableContentHtml = `<p style="text-align:center;color:#64748b;padding:1.5rem;">No ${channelTitle} synced yet for the selected hospital / phone.</p>`;
    } else {
      const trs = channelRows
        .slice(0, 200)
        .map((m) => {
          const meta = getHospitalMeta(m);
          const isIncoming = (m.direction || "").toLowerCase() === "incoming";
          const status = m.reply_status || (isIncoming ? "no_reply" : "sent");
          const isNoReply = status === "no_reply";
          const statusBadge =
            status === "no_reply"
              ? `<span class="pt-status-badge pt-no-reply">⚠ No Reply</span>`
              : status === "replied"
              ? `<span class="pt-status-badge pt-replied">✓ Replied</span>`
              : `<span class="pt-status-badge pt-sent">↗ Sent</span>`;
          const desk = m.desk_label || "Unassigned Desk";
          const devId = m.device_id || "";
          const phoneForAction = m.normalized_phone || (/\d{7,}/.test(m.sender_contact || "") ? m.sender_contact : "");

          return `
          <tr class="${isNoReply ? "pt-row-noreply" : ""}">
            <td style="font-size:12px;color:#64748b;white-space:nowrap;">${escapeHtml(formatDateTime(m.occurred_at || m.created_at))}</td>
            <td><span class="tenant-pill ${meta.badgeClass}">${meta.code}</span></td>
            <td>
              <div class="pt-device-chip">
                <span class="pt-device-desk">${escapeHtml(desk)}</span>
                ${devId ? `<span class="pt-device-id" title="${escapeHtml(devId)}">${escapeHtml(devId.slice(0, 12))}</span>` : ""}
              </div>
            </td>
            <td>
              <div style="font-weight:600;">${escapeHtml(m.sender_name || "Unknown")}</div>
              <div style="font-family:monospace;font-size:11.5px;color:#64748b;">${escapeHtml(m.sender_contact || m.normalized_phone || "—")}</div>
            </td>
            <td><span class="badge-pill ${isIncoming ? "incoming" : "outgoing"}">${isIncoming ? "Incoming" : "Outgoing"}</span></td>
            <td>
              <div class="pt-msg-preview">
                ${m.subject ? `<div class="pt-msg-subject">${escapeHtml(m.subject)}</div>` : ""}
                <div>${escapeHtml(m.message_preview || "—")}</div>
              </div>
            </td>
            <td>${statusBadge}</td>
            <td>
              ${
                phoneForAction
                  ? `<div style="display:flex;gap:4px;">
                      <button class="sar-btn sar-btn-sm sar-btn-dial sar-u-dial" data-phone="${escapeHtml(phoneForAction)}" title="Call">📞</button>
                      <button class="sar-btn sar-btn-sm sar-btn-wa sar-pt-wa" data-phone="${escapeHtml(phoneForAction)}" data-name="${escapeHtml(m.sender_name || "Patient")}" data-hosp="${meta.code}" title="WhatsApp">💬</button>
                      <button class="sar-btn sar-btn-sm sar-u-lead" data-lead="" data-phone="${escapeHtml(phoneForAction)}" title="Open/Create Lead">👤</button>
                    </div>`
                  : `<span style="font-size:11px;color:#94a3b8;">—</span>`
              }
            </td>
          </tr>`;
        })
        .join("");

      tableContentHtml = `
        <div class="table-responsive">
          <table class="hummatic-table">
            <thead><tr><th>Time</th><th>Branch</th><th>Phone / Desk</th><th>Sender</th><th>Direction</th><th>Message Preview</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody>${trs}</tbody>
          </table>
        </div>`;
    }
  }

  const hbs = (Array.isArray(_state.data?.deviceHeartbeats) ? _state.data.deviceHeartbeats : [])
    .filter((hb) => (_state.unifiedScope === "ALL" || resolveHospitalCode(hb) === _state.unifiedScope))
    .filter((hb) => (_state.phoneTrackerDevice === "ALL" || hb.device_id === _state.phoneTrackerDevice));

  const healthStripHtml = hbs.length
    ? `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px;margin-bottom:14px;">
        ${hbs.map((hb) => {
          const seenMs = hb.last_seen_at ? new Date(hb.last_seen_at).getTime() : 0;
          const minsAgo = seenMs ? Math.max(0, Math.round((Date.now() - seenMs) / 60000)) : 9999;
          const online = minsAgo <= 45;
          const isLoggedIn = hb.is_logged_in !== false;
          const meta = getHospitalMeta(hb);
          return `
            <div style="background:#fff;border:1px solid ${online ? "#bbf7d0" : "#fecaca"};border-left:4px solid ${online ? "#16a34a" : "#dc2626"};border-radius:10px;padding:10px 12px;font-size:12px;">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;gap:6px;flex-wrap:wrap;">
                <div><span class="tenant-pill ${meta.badgeClass}">${meta.code}</span> <strong>${escapeHtml(getDeviceDisplayName(hb))}</strong></div>
                <div style="display:flex;gap:4px;align-items:center;">
                  <span class="badge-pill ${isLoggedIn ? "converted" : "invalid"}">${isLoggedIn ? "🔐 Logged In" : "🔓 Logged Out"}</span>
                  <span class="badge-pill ${online ? "completed" : "invalid"}">${online ? "🟢 Online" : `🔴 Offline (${minsAgo}m)`}</span>
                </div>
              </div>
              ${hb.executive_email ? `<div style="font-size:11px;color:#334155;margin-bottom:4px;">👤 ${escapeHtml(hb.executive_email)}</div>` : ""}
              <div style="color:#475569;display:flex;flex-wrap:wrap;gap:8px;font-size:11px;">
                <span>🔋 ${hb.battery_pct ?? "—"}%</span>
                <span>🔔 WA/Mail: <strong>${hb.notification_access ? "ON" : "OFF"}</strong></span>
                <span>💬 SMS: <strong>${hb.sms_granted ? "ON" : "OFF"}</strong></span>
                <span>📞 Calls: <strong>${hb.call_log_granted ? "ON" : "OFF"}</strong></span>
                <span>🎙 Audio: <strong>${hb.audio_granted ? "ON" : "OFF"}</strong></span>
                <span>v${escapeHtml(hb.app_version || "—")}</span>
              </div>
            </div>`;
        }).join("")}
      </div>`
    : "";

  return `
    <div class="pt-filter-bar">
      <div class="pt-filter-group">
        <span class="pt-filter-label">Hospital</span>
        <select id="sarPtHospital" class="hummatic-select" style="width:200px;">${hospOpts}</select>
        <span class="pt-filter-label" style="margin-left:6px;">Individual Phone</span>
        <select id="sarPtDevice" class="hummatic-select" style="width:270px;">${phoneOpts}</select>
      </div>
      <div style="font-size:12px;color:#64748b;font-weight:600;">
        ${phones.length} physical phone${phones.length === 1 ? "" : "s"} tracked
      </div>
    </div>
    ${healthStripHtml}
    ${kpiCardsHtml}
    ${subTabsHtml}
    <div class="content-card">
      ${tableContentHtml}
    </div>
  `;
}

function computeEodPeriodData(period, scope = _state.unifiedScope) {
  const base = computeHospitalReport({ period, scope });
  const { startDate, endDate } = getPeriodBounds(period, new Date());
  const startMs = startDate.getTime();
  const endMs = endDate.getTime();
  const calls = Array.isArray(_state.data?.calls) ? _state.data.calls : [];
  const msgs = Array.isArray(_state.data?.deviceMessages) ? _state.data.deviceMessages : [];

  const rows = base.byHospital.map((h) => {
    const hCalls = calls.filter((c) => resolveHospitalCode(c) === h.code && inRange(c.started_at || c.created_at, startMs, endMs));
    const hMsgs = msgs.filter((m) => resolveHospitalCode(m) === h.code && inRange(m.occurred_at || m.created_at, startMs, endMs));

    const recordedCalls = hCalls.filter((c) => Boolean(c.recording_url)).length;
    const connectedCalls = hCalls.filter((c) => Number(c.duration || 0) > 0 || (c.status || "").toLowerCase() === "completed").length;

    const deviceSet = new Set();
    hCalls.forEach((c) => {
      const k = c.provider_metadata?.device_id || c.provider_metadata?.desk_label || c.executive_id;
      if (k) deviceSet.add(String(k));
    });
    hMsgs.forEach((m) => {
      const k = m.device_id || m.desk_label || m.executive_email;
      if (k) deviceSet.add(String(k));
    });

    const wa = hMsgs.filter((m) => m.channel === "whatsapp");
    const sms = hMsgs.filter((m) => m.channel === "sms");
    const mail = hMsgs.filter((m) => m.channel === "email");

    return {
      ...h,
      connectedDevices: deviceSet.size,
      connectedCalls,
      recordedCalls,
      waRecv: wa.filter((m) => m.direction === "incoming").length,
      waReplied: wa.filter((m) => m.direction === "incoming" && m.reply_status === "replied").length,
      waNoReply: wa.filter((m) => m.direction === "incoming" && m.reply_status === "no_reply").length,
      smsRecv: sms.filter((m) => m.direction === "incoming").length,
      smsSent: sms.filter((m) => m.direction === "outgoing").length,
      smsNoReply: sms.filter((m) => m.direction === "incoming" && m.reply_status === "no_reply").length,
      mailRecv: mail.filter((m) => m.direction === "incoming").length,
      mailNoReply: mail.filter((m) => m.direction === "incoming" && m.reply_status === "no_reply").length,
    };
  });

  const totals = rows.reduce(
    (acc, r) => {
      acc.connectedDevices += r.connectedDevices;
      acc.totalCalls += r.totalCalls;
      acc.incoming += r.incoming;
      acc.outgoing += r.outgoing;
      acc.missedCalls += r.missedCalls;
      acc.connectedCalls += r.connectedCalls;
      acc.recordedCalls += r.recordedCalls;
      acc.waRecv += r.waRecv;
      acc.waReplied += r.waReplied;
      acc.waNoReply += r.waNoReply;
      acc.smsRecv += r.smsRecv;
      acc.smsSent += r.smsSent;
      acc.smsNoReply += r.smsNoReply;
      acc.mailRecv += r.mailRecv;
      acc.mailNoReply += r.mailNoReply;
      acc.newLeads += r.newLeads;
      acc.followupsTaken += r.followupsTaken;
      return acc;
    },
    {
      connectedDevices: 0, totalCalls: 0, incoming: 0, outgoing: 0, missedCalls: 0,
      connectedCalls: 0, recordedCalls: 0, waRecv: 0, waReplied: 0, waNoReply: 0,
      smsRecv: 0, smsSent: 0, smsNoReply: 0, mailRecv: 0, mailNoReply: 0,
      newLeads: 0, followupsTaken: 0,
    }
  );

  return { period, startIso: base.startIso, endIso: base.endIso, rows, totals };
}

function renderEodSectionCard(title, subtitle, eod) {
  const rowsHtml = eod.rows.map((r) => `
    <tr class="eod-tenant-row" data-eod-hosp="${r.code}" style="cursor:pointer;" title="Click to open ${r.code} in Phone Tracker">
      <td>
        <span class="tenant-pill ${r.badgeClass}">${r.code}</span>
        <strong>${escapeHtml(r.name)}</strong>
        <div style="font-size:11px;color:#64748b;margin-top:2px;">📱 ${r.connectedDevices} connected phone${r.connectedDevices === 1 ? "" : "s"}</div>
      </td>
      <td><strong>${r.totalCalls}</strong> <span style="font-size:11px;color:#64748b;">(${r.incoming}↓ ${r.outgoing}↑)</span></td>
      <td><span class="badge-pill ${r.missedCalls > 0 ? "invalid" : "completed"}">${r.missedCalls}</span></td>
      <td><strong>${r.recordedCalls}</strong> / ${r.connectedCalls}</td>
      <td>${r.waRecv} <span style="font-size:11px;color:#15803d;">(${r.waReplied}✓)</span> ${r.waNoReply > 0 ? `<span class="pt-status-badge pt-status-noreply">${r.waNoReply} pending</span>` : ""}</td>
      <td>${r.smsRecv}↓ / ${r.smsSent}↑ ${r.smsNoReply > 0 ? `<span class="pt-status-badge pt-status-noreply">${r.smsNoReply}</span>` : ""}</td>
      <td>${r.mailRecv} ${r.mailNoReply > 0 ? `<span class="pt-status-badge pt-status-noreply">${r.mailNoReply} pending</span>` : ""}</td>
      <td>${r.newLeads}</td>
      <td><span class="badge-pill converted">${r.followupsTaken}</span></td>
    </tr>`).join("");

  const t = eod.totals;
  return `
    <div class="content-card" style="margin-bottom:16px;">
      <div class="section-heading-teal" style="justify-content:space-between;flex-wrap:wrap;gap:8px;">
        <div style="display:flex;align-items:center;gap:8px;">
          <span class="teal-bar"></span>
          <h2>${escapeHtml(title)}</h2>
          <span style="font-size:12px;color:#64748b;font-weight:500;">(${escapeHtml(subtitle)})</span>
        </div>
        <div style="font-size:12px;color:#475569;font-weight:600;">
          📱 ${t.connectedDevices} Phones • 📞 ${t.totalCalls} Calls • 🎙 ${t.recordedCalls} Recs • 💬 ${t.waNoReply} WA Pending
        </div>
      </div>
      <div class="table-responsive">
        <table class="hummatic-table">
          <thead>
            <tr>
              <th>Connected Tenant</th>
              <th>Calls (In/Out)</th>
              <th>Missed</th>
              <th>Recorded</th>
              <th>WhatsApp</th>
              <th>SMS (In/Out)</th>
              <th>Mails</th>
              <th>New Leads</th>
              <th>Followups Taken</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
            <tr style="background:#f8fafc;font-weight:700;border-top:2px solid #cbd5e1;">
              <td>Network Total (${eod.rows.length} Tenants)</td>
              <td>${t.totalCalls} (${t.incoming}↓ ${t.outgoing}↑)</td>
              <td>${t.missedCalls}</td>
              <td>${t.recordedCalls} / ${t.connectedCalls}</td>
              <td>${t.waRecv} (${t.waReplied}✓ / ${t.waNoReply} pending)</td>
              <td>${t.smsRecv}↓ / ${t.smsSent}↑</td>
              <td>${t.mailRecv} (${t.mailNoReply} pending)</td>
              <td>${t.newLeads}</td>
              <td>${t.followupsTaken}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>`;
}

function renderEodReportPanel() {
  const sections = [
    { key: "daily", title: "📅 Day EOD Report (Today)", subtitle: "Today 00:00 → Now" },
    { key: "weekly", title: "📆 Week EOD Report (Last 7 Days)", subtitle: "Rolling 7-Day Window" },
    { key: "monthly", title: "🗓 Month EOD Report (Last 30 Days)", subtitle: "Rolling 30-Day Window" },
  ];
  const activeSections = _state.eodSectionFilter === "all"
    ? sections
    : sections.filter((s) => s.key === _state.eodSectionFilter);

  const cardsHtml = activeSections
    .map((s) => renderEodSectionCard(s.title, s.subtitle, computeEodPeriodData(s.key, _state.unifiedScope)))
    .join("");

  return `
    <div class="sar-toolbar" style="margin-bottom:14px;">
      <div class="sar-btn-group">
        <button class="sar-tab-btn ${_state.eodSectionFilter === "all" ? "active" : ""}" data-eod-view="all">All (Day + Week + Month)</button>
        <button class="sar-tab-btn ${_state.eodSectionFilter === "daily" ? "active" : ""}" data-eod-view="daily">Day</button>
        <button class="sar-tab-btn ${_state.eodSectionFilter === "weekly" ? "active" : ""}" data-eod-view="weekly">Week</button>
        <button class="sar-tab-btn ${_state.eodSectionFilter === "monthly" ? "active" : ""}" data-eod-view="monthly">Month</button>
      </div>
      <div class="sar-controls">
        <button id="sarEodExportCsv" class="sar-btn">⬇ Export EOD CSV</button>
        <button id="sarEodPrint" class="sar-btn sar-btn-primary">🖨 Print EOD</button>
      </div>
    </div>
    ${cardsHtml}
  `;
}

function computeSlaMetrics(scope = _state.unifiedScope) {
  const nowMs = Date.now();
  const inScope = (row) => scope === "ALL" || resolveHospitalCode(row) === scope;

  const missedBreaches = (Array.isArray(_state.data?.calls) ? _state.data.calls : []).filter((c) => {
    if (!inScope(c) || !isPendingMissedCall(c.status)) return false;
    const t = new Date(c.started_at || c.created_at || 0).getTime();
    return t > 0 && nowMs - t > 15 * 60_000;
  }).length;

  const msgs = (Array.isArray(_state.data?.deviceMessages) ? _state.data.deviceMessages : []).filter(inScope);
  const msgBreaches = msgs.filter((m) => {
    if (m.direction !== "incoming" || m.reply_status !== "no_reply") return false;
    const t = new Date(m.occurred_at || m.created_at || 0).getTime();
    return t > 0 && nowMs - t > 2 * 3600_000;
  }).length;

  const replyDurations = msgs
    .filter((m) => m.direction === "incoming" && m.reply_status === "replied" && m.replied_at && m.occurred_at)
    .map((m) => Math.max(0, (new Date(m.replied_at).getTime() - new Date(m.occurred_at).getTime()) / 60_000))
    .filter((mins) => Number.isFinite(mins) && mins <= 7 * 24 * 60);

  const avgReplyMins = replyDurations.length
    ? Math.round(replyDurations.reduce((a, b) => a + b, 0) / replyDurations.length)
    : null;

  const offlinePhones = (Array.isArray(_state.data?.deviceHeartbeats) ? _state.data.deviceHeartbeats : []).filter((hb) => {
    if (!inScope(hb)) return false;
    const t = hb.last_seen_at ? new Date(hb.last_seen_at).getTime() : 0;
    return !t || nowMs - t > 45 * 60_000;
  }).length;

  return { missedBreaches, msgBreaches, avgReplyMins, offlinePhones };
}

const LEGACY_TAB_MAP = {
  calls: { tab: "calls-hub", key: "callsSubTab", sub: "calls" },
  recordings: { tab: "calls-hub", key: "callsSubTab", sub: "recordings" },
  "phone-tracker": { tab: "calls-hub", key: "callsSubTab", sub: "phone-tracker" },
  "meta-ads": { tab: "leads-hub", key: "leadsSubTab", sub: "meta-ads" },
  leads: { tab: "leads-hub", key: "leadsSubTab", sub: "leads" },
  reports: { tab: "reports-hub", key: "reportsSubTab", sub: "reports" },
  "eod-report": { tab: "reports-hub", key: "reportsSubTab", sub: "eod-report" },
  users: { tab: "admin-hub", key: "adminSubTab", sub: "users" },
  followups: { tab: "admin-hub", key: "adminSubTab", sub: "followups" },
  reminders: { tab: "admin-hub", key: "adminSubTab", sub: "reminders" },
  "audit-log": { tab: "admin-hub", key: "adminSubTab", sub: "audit-log" },
};

const VALID_HUB_TABS = new Set(["overview", "complaints", "calls-hub", "leads-hub", "reports-hub", "admin-hub"]);

function normalizeUnifiedTab(rawTab) {
  const t = String(rawTab || "").trim();
  const mapped = LEGACY_TAB_MAP[t];
  if (mapped) {
    _state[mapped.key] = mapped.sub;
    _state.unifiedTab = mapped.tab;
    return mapped.tab;
  }
  _state.unifiedTab = VALID_HUB_TABS.has(t) ? t : "overview";
  return _state.unifiedTab;
}

function renderSubPillsHtml(groupKey, items, activeId) {
  return `<div class="sar-subpills" role="tablist">${items
    .map(
      (it) =>
        `<button type="button" role="tab" aria-selected="${activeId === it.id}" class="sar-subpill ${activeId === it.id ? "active" : ""}" data-sar-subgroup="${groupKey}" data-sar-subtab="${it.id}">${it.label}${typeof it.count === "number" ? ` <span class="sar-badge-count">${it.count}</span>` : ""}</button>`
    )
    .join("")}</div>`;
}

function renderSlaBannerHtml(complaints = []) {
  const sla = computeSlaMetrics(_state.unifiedScope);
  const compCount = Array.isArray(complaints) ? countActiveComplaints(complaints) : 0;
  const critCount = compCount > 0 ? complaints.filter((c) => c.severity === "critical").length : 0;
  const hasAlert = sla.missedBreaches > 0 || sla.msgBreaches > 0 || sla.offlinePhones > 0 || compCount > 0;
  const compLink = compCount > 0
    ? `<button class="sar-btn sar-btn-sm" data-sla-jump="complaints" style="border-color:${critCount > 0 ? "#dc2626" : "#f59e0b"};color:${critCount > 0 ? "#b91c1c" : "#b45309"};background:${critCount > 0 ? "#fef2f2" : "#fffbeb"};">
          🚨 <strong>${compCount}</strong> Issue${compCount === 1 ? "" : "s"} — View Complaints →
        </button>`
    : "";
  return `
    <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between;background:${hasAlert ? "#fff7ed" : "#f0fdf4"};border:1px solid ${hasAlert ? "#fed7aa" : "#bbf7d0"};border-radius:10px;padding:8px 12px;margin-bottom:12px;font-size:12px;">
      <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;">
        <strong>${hasAlert ? "⚠ SLA Monitor" : "✅ SLA Healthy"}</strong>
        ${compLink}
        <button class="sar-btn sar-btn-sm" data-sla-jump="reminders" style="border-color:${sla.missedBreaches > 0 ? "#ef4444" : "#cbd5e1"};color:${sla.missedBreaches > 0 ? "#b91c1c" : "#334155"};">
          📞 Missed &gt;15m: <strong>${sla.missedBreaches}</strong>
        </button>
        <button class="sar-btn sar-btn-sm" data-sla-jump="whatsapp" style="border-color:${sla.msgBreaches > 0 ? "#f59e0b" : "#cbd5e1"};color:${sla.msgBreaches > 0 ? "#b45309" : "#334155"};">
          💬 No Reply &gt;2h: <strong>${sla.msgBreaches}</strong>
        </button>
        <button class="sar-btn sar-btn-sm" data-sla-jump="phone-tracker" style="border-color:${sla.offlinePhones > 0 ? "#ef4444" : "#cbd5e1"};color:${sla.offlinePhones > 0 ? "#b91c1c" : "#334155"};">
          📱 Offline Phones: <strong>${sla.offlinePhones}</strong>
        </button>
      </div>
      <div style="color:#475569;font-weight:600;">
        ⏱ Avg Msg Reply Time: <strong>${sla.avgReplyMins !== null ? `${sla.avgReplyMins}m` : "—"}</strong>
      </div>
    </div>`;
}

let _realtimeChannel = null;
let _realtimeTimer = null;
let _realtimePollTimer = null;
let _pendingRealtimeRefresh = false;
let _searchDebounceTimer = null;

function isAdminAudioPlaying() {
  return Array.from(document.querySelectorAll("audio")).some((a) => !a.paused && !a.ended);
}

function isUserInteractingInAdmin(root) {
  const ae = document.activeElement;
  if (!ae || !root || !root.contains(ae)) return false;
  const tag = (ae.tagName || "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || ae.isContentEditable;
}

function ensureAdminRealtime(root) {
  const flushOrDeferRefresh = () => {
    if (!document.body.contains(root)) return;
    if (isAdminAudioPlaying() || isUserInteractingInAdmin(root)) {
      _pendingRealtimeRefresh = true;
      return;
    }
    _pendingRealtimeRefresh = false;
    renderUnifiedAdminCenter(root, { force: true });
  };

  const triggerRefresh = () => {
    if (_realtimeTimer) clearTimeout(_realtimeTimer);
    _realtimeTimer = setTimeout(flushOrDeferRefresh, 4000);
  };

  if (!root.dataset.audioRefreshBound) {
    root.dataset.audioRefreshBound = "1";
    const onIdleRefreshCheck = () => {
      if (_pendingRealtimeRefresh && !isAdminAudioPlaying() && !isUserInteractingInAdmin(root)) {
        triggerRefresh();
      }
    };
    root.addEventListener("pause", onIdleRefreshCheck, true);
    root.addEventListener("ended", onIdleRefreshCheck, true);
    root.addEventListener("focusout", onIdleRefreshCheck, true);
  }

  if (!_realtimePollTimer) {
    _realtimePollTimer = setInterval(() => {
      if (document.visibilityState === "visible" && document.body.contains(root)) {
        flushOrDeferRefresh();
      }
    }, 60000);
  }
  if (_realtimeChannel || typeof supabase?.channel !== "function") return;
  _realtimeChannel = supabase
    .channel("admin-live-sync")
    .on("postgres_changes", { event: "*", schema: "public", table: "calls" }, triggerRefresh)
    .on("postgres_changes", { event: "*", schema: "public", table: "device_messages" }, triggerRefresh)
    .on("postgres_changes", { event: "*", schema: "public", table: "device_heartbeats" }, triggerRefresh)
    .on("postgres_changes", { event: "*", schema: "public", table: "leads" }, triggerRefresh)
    .on("postgres_changes", { event: "*", schema: "public", table: "followups" }, triggerRefresh)
    .on("postgres_changes", { event: "*", schema: "public", table: "reminders" }, triggerRefresh)
    .on("postgres_changes", { event: "*", schema: "public", table: "audit_logs" }, triggerRefresh)
    .subscribe();
}

function renderNetworkOverviewPanel() {
  const calls = Array.isArray(_state.data?.calls) ? _state.data.calls : [];
  const msgs = Array.isArray(_state.data?.deviceMessages) ? _state.data.deviceMessages : [];
  const hbs = Array.isArray(_state.data?.deviceHeartbeats) ? _state.data.deviceHeartbeats : [];
  const staff = Array.isArray(_state.data?.staff) ? _state.data.staff : [];

  const targetCodes = _state.unifiedScope === "ALL" ? HOSPITAL_CODES : [ _state.unifiedScope ].filter((c) => HOSPITALS[c]);
  const hbByDev = new Map();
  const hbByEmail = new Map();
  hbs.forEach((hb) => {
    if (hb.device_id) hbByDev.set(hb.device_id, hb);
    if (hb.executive_email) hbByEmail.set(hb.executive_email.toLowerCase(), hb);
  });

  const totalOnline = hbs.filter((hb) => hb.last_seen_at && (Date.now() - new Date(hb.last_seen_at).getTime()) <= 45 * 60_000).length;
  const totalLoggedIn = hbs.filter((hb) => hb.is_logged_in !== false).length;
  const totalRecs = calls.filter((c) => Boolean(c.recording_url)).length;
  const totalMissed = calls.filter((c) => isPendingMissedCall(c.status)).length;
  const totalNoReply = msgs.filter((m) => m.direction === "incoming" && m.reply_status === "no_reply").length;

  const hospOptsForForm = HOSPITAL_CODES.map((c) => `<option value="${c}">${c} — ${escapeHtml(HOSPITALS[c].name)}</option>`).join("");

  const hospitalBlocks = targetCodes.map((code) => {
    const meta = HOSPITALS[code] || { code, name: code, city: "", badgeClass: "ssm" };
    const hCalls = calls.filter((c) => resolveHospitalCode(c) === code);
    const hMsgs = msgs.filter((m) => resolveHospitalCode(m) === code);
    const hRecs = hCalls.filter((c) => Boolean(c.recording_url)).length;
    const hMissed = hCalls.filter((c) => isPendingMissedCall(c.status)).length;

    // Build unified mobile list for this hospital from heartbeats + executive profiles + phone tracker keys
    const mobileMap = new Map();
    hbs.filter((hb) => resolveHospitalCode(hb) === code).forEach((hb) => {
      const key = `${code}::${hb.device_id}`;
      mobileMap.set(key, {
        key,
        hospitalCode: code,
        deviceId: hb.device_id,
        deskLabel: getDeviceDisplayName(hb),
        email: hb.executive_email || "",
        hb,
      });
    });
    staff.filter((s) => resolveHospitalCode(s) === code && (s.role || "").toUpperCase() === "EXECUTIVE").forEach((s) => {
      const emailLow = (s.email || "").toLowerCase();
      const linkedHb = hbByEmail.get(emailLow);
      if (linkedHb && mobileMap.has(`${code}::${linkedHb.device_id}`)) return;
      const key = linkedHb ? `${code}::${linkedHb.device_id}` : `${code}::desk:${(s.full_name || s.email || "").toLowerCase()}`;
      if (!mobileMap.has(key)) {
        mobileMap.set(key, {
          key,
          hospitalCode: code,
          deviceId: linkedHb?.device_id || "",
          deskLabel: s.full_name || s.email || "Executive Phone",
          email: s.email || "",
          hb: linkedHb || null,
        });
      }
    });
    collectDistinctPhones(hCalls, hMsgs, code).forEach((p) => {
      if (!mobileMap.has(p.key)) {
        mobileMap.set(p.key, {
          key: p.key,
          hospitalCode: code,
          deviceId: p.deviceId,
          deskLabel: p.deskLabel || p.label,
          email: p.executiveEmail || "",
          hb: p.deviceId ? hbByDev.get(p.deviceId) : null,
        });
      }
    });

    const mobiles = Array.from(mobileMap.values());
    const mobileRows = mobiles.length
      ? mobiles.map((m) => {
          const hb = m.hb;
          const seenMs = hb?.last_seen_at ? new Date(hb.last_seen_at).getTime() : 0;
          const minsAgo = seenMs ? Math.max(0, Math.round((Date.now() - seenMs) / 60000)) : null;
          const online = minsAgo !== null && minsAgo <= 45;
          const loggedIn = hb ? hb.is_logged_in !== false : false;
          const mCalls = hCalls.filter((c) => {
            const dev = String(c.device_id || c.provider_metadata?.device_id || "").trim();
            if (dev && m.deviceId) return dev === m.deviceId;
            const d = extractDeskLabel(c);
            return d && m.deskLabel && d.toLowerCase() === m.deskLabel.toLowerCase();
          });
          const mMsgs = hMsgs.filter((msg) => {
            if (msg.device_id && m.deviceId) return msg.device_id === m.deviceId;
            return msg.desk_label && m.deskLabel && msg.desk_label.toLowerCase() === m.deskLabel.toLowerCase();
          });
          const mRecs = mCalls.filter((c) => Boolean(c.recording_url)).length;
          const mWa = mMsgs.filter((x) => x.channel === "whatsapp").length;
          const mSms = mMsgs.filter((x) => x.channel === "sms").length;
          const mMail = mMsgs.filter((x) => x.channel === "email").length;
          const mPending = mMsgs.filter((x) => x.direction === "incoming" && x.reply_status === "no_reply").length;

          return `
            <tr>
              <td>
                <strong>${escapeHtml(m.deskLabel)}</strong>
                <div style="font-size:11px;color:#64748b;">${escapeHtml(m.email || "—")}${m.deviceId ? ` · <code>${escapeHtml(m.deviceId.slice(0, 10))}</code>` : ""}</div>
              </td>
              <td>
                ${hb
                  ? `<span class="badge-pill ${loggedIn ? "converted" : "invalid"}">${loggedIn ? "🔐 Logged In" : "🔓 Logged Out"}</span>
                     <span class="badge-pill ${online ? "completed" : "invalid"}">${online ? "🟢 Online" : `🔴 ${minsAgo}m ago`}</span>`
                  : `<span class="badge-pill" style="background:#f1f5f9;color:#64748b;">⚪ Awaiting APK Login</span>`}
              </td>
              <td style="font-size:11.5px;color:#475569;">
                ${hb ? `🔋 ${hb.battery_pct ?? "—"}% • WA:${hb.notification_access ? "✓" : "✕"} • SMS:${hb.sms_granted ? "✓" : "✕"} • v${escapeHtml(hb.app_version || "—")}` : "Not connected yet"}
              </td>
              <td><strong>${mCalls.length}</strong> <span style="font-size:11px;color:#0f766e;">(🎙 ${mRecs})</span></td>
              <td style="font-size:12px;">💬 ${mWa} • 📱 ${mSms} • ✉ ${mMail}${mPending > 0 ? ` <span class="pt-status-badge pt-status-noreply">${mPending} pending</span>` : ""}</td>
              <td>
                <button class="sar-btn sar-btn-sm sar-btn-primary sar-ov-open-mobile" data-hosp="${code}" data-key="${escapeHtml(m.key)}">📊 Open Dashboard →</button>
              </td>
            </tr>`;
        }).join("")
      : `<tr><td colspan="6" style="text-align:center;color:#94a3b8;padding:12px;">No mobiles registered under ${code} yet — click "+ New Mobile Login" above.</td></tr>`;

    return `
      <div class="content-card" style="margin-bottom:16px;">
        <div class="section-heading-teal" style="justify-content:space-between;flex-wrap:wrap;gap:8px;">
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="tenant-pill ${meta.badgeClass}">${code}</span>
            <h2 style="margin:0;">${escapeHtml(meta.name)}</h2>
            <span style="font-size:12px;color:#64748b;">(${mobiles.length} mobile${mobiles.length === 1 ? "" : "s"})</span>
          </div>
          <div style="display:flex;align-items:center;gap:10px;font-size:12px;font-weight:600;color:#334155;">
            <span>📞 ${hCalls.length} Calls</span>
            <span>🎙 ${hRecs} Recs</span>
            <span style="color:${hMissed > 0 ? "#dc2626" : "#15803d"};">⚠ ${hMissed} Missed</span>
            <button class="sar-btn sar-btn-sm sar-ov-open-hosp" data-hosp="${code}">🏥 Hospital View →</button>
          </div>
        </div>
        <div class="table-responsive">
          <table class="hummatic-table">
            <thead><tr><th>Mobile / Executive</th><th>Device Status</th><th>Health &amp; Permissions</th><th>Calls &amp; Recs</th><th>WA / SMS / Mails</th><th>Redirect</th></tr></thead>
            <tbody>${mobileRows}</tbody>
          </table>
        </div>
      </div>`;
  }).join("");

  return `
    <div style="display:flex;flex-wrap:wrap;gap:10px;justify-content:space-between;align-items:center;margin-bottom:14px;">
      <div style="font-size:13px;color:#475569;font-weight:600;">
        Complete Network Overview — All Hospitals &amp; Individual Mobiles
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button id="btnToggleNewHospForm" class="sar-btn">🏥 + Create Hospital</button>
        <button id="btnToggleNewMobileForm" class="sar-btn sar-btn-primary">📱 + Create Mobile Login</button>
      </div>
    </div>

    <div id="sarNewHospitalBox" class="content-card hidden" style="margin-bottom:14px;border-left:4px solid #0891b2;">
      <h3 style="margin:0 0 10px;font-size:14px;">🏥 Create Multi-Tenant Hospital</h3>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px;">
        <input id="inpNewHospCode" class="hummatic-input" placeholder="Code (e.g. SHB)" maxlength="12" />
        <input id="inpNewHospName" class="hummatic-input" placeholder="Hospital Full Name" />
        <input id="inpNewHospCity" class="hummatic-input" placeholder="City (e.g. Bangalore)" />
        <input id="inpNewHospPhone" class="hummatic-input" placeholder="Helpline Phone" />
      </div>
      <div style="margin-top:10px;display:flex;gap:8px;">
        <button id="btnSaveNewHospital" class="sar-btn sar-btn-primary">Save Hospital</button>
        <button id="btnCancelNewHospital" class="sar-btn">Cancel</button>
      </div>
    </div>

    <div id="sarNewMobileBox" class="content-card hidden" style="margin-bottom:14px;border-left:4px solid #0d9488;">
      <h3 style="margin:0 0 10px;font-size:14px;">📱 Create Isolated Mobile Login (Zero Overlap)</h3>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:8px;">
        <select id="inpNewMobHosp" class="hummatic-select">${hospOptsForForm}</select>
        <input id="inpNewMobName" class="hummatic-input" placeholder="Mobile / Desk Name (e.g. Mysore Phone 6)" />
        <input id="inpNewMobEmail" type="email" class="hummatic-input" placeholder="Login Email (e.g. smh.phone6@santasa.com)" />
        <input id="inpNewMobPwd" type="text" class="hummatic-input" placeholder="Password (min 6 chars)" value="Santasa@2026!" />
      </div>
      <div style="margin-top:10px;display:flex;gap:8px;">
        <button id="btnSaveNewMobile" class="sar-btn sar-btn-primary">Create Mobile Account</button>
        <button id="btnCancelNewMobile" class="sar-btn">Cancel</button>
      </div>
    </div>

    <div class="sar-kpi-grid" style="margin-bottom:14px;">
      <div class="sar-kpi-card in"><div class="sar-kpi-label">Hospitals</div><div class="sar-kpi-val">${targetCodes.length}</div><div class="sar-kpi-sub">Active Tenants</div></div>
      <div class="sar-kpi-card done"><div class="sar-kpi-label">Mobiles Linked</div><div class="sar-kpi-val">${hbs.length}</div><div class="sar-kpi-sub">${totalLoggedIn} Logged In • ${totalOnline} Online</div></div>
      <div class="sar-kpi-card out"><div class="sar-kpi-label">Total Calls</div><div class="sar-kpi-val">${_state.counts.calls ?? calls.length}</div><div class="sar-kpi-sub">🎙 ${totalRecs} Recorded</div></div>
      <div class="sar-kpi-card miss"><div class="sar-kpi-label">Missed Pending</div><div class="sar-kpi-val">${totalMissed}</div><div class="sar-kpi-sub">Needs Callback</div></div>
      <div class="sar-kpi-card fup"><div class="sar-kpi-label">Msgs / WA / Mail</div><div class="sar-kpi-val">${_state.counts.deviceMessages ?? msgs.length}</div><div class="sar-kpi-sub">${totalNoReply} No Reply</div></div>
    </div>

    ${hospitalBlocks}
  `;
}

function renderUsersCrudPanel() {
  const staff = filterByScopeAndSearch(
    _state.data.staff,
    (u) => `${u.full_name || ""} ${u.email || ""} ${u.hospital_code || ""} ${u.role || ""}`
  );
  const hbs = Array.isArray(_state.data?.deviceHeartbeats) ? _state.data.deviceHeartbeats : [];
  const hbByEmail = new Map();
  hbs.forEach((h) => {
    if (h.executive_email) hbByEmail.set(h.executive_email.toLowerCase(), h);
  });

  const currentUserEmail = String(_callbacks.getCurrentUser?.()?.email || "").toLowerCase();
  const hospOpts = HOSPITAL_CODES.map((c) => `<option value="${c}">${c} — ${escapeHtml(HOSPITALS[c].name)}</option>`).join("");

  const trs = staff.length
    ? staff.map((u) => {
        const meta = getHospitalMeta(u);
        const hb = hbByEmail.get((u.email || "").toLowerCase());
        const isSelf = (u.email || "").toLowerCase() === currentUserEmail || (u.role || "").toUpperCase() === "SUPER_ADMIN";
        const devStatus = hb
          ? `<span class="badge-pill ${hb.is_logged_in !== false ? "converted" : "invalid"}">${hb.is_logged_in !== false ? "🔐 Logged In" : "🔓 Logged Out"}</span> <span style="font-size:11px;color:#64748b;">${escapeHtml(hb.desk_label || "")}</span>`
          : `<span style="font-size:11px;color:#94a3b8;">⚪ No phone linked</span>`;
        return `
          <tr>
            <td><strong>${escapeHtml(u.full_name || "User")}</strong><div style="font-size:11.5px;color:#64748b;">${escapeHtml(u.email || "")}</div></td>
            <td><span class="tenant-pill ${meta.badgeClass}">${meta.code}</span> ${escapeHtml(meta.name)}</td>
            <td><span class="badge-pill in-progress">${escapeHtml(u.role || "EXECUTIVE")}</span></td>
            <td>${devStatus}</td>
            <td>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button class="sar-btn sar-btn-sm sar-usr-edit" data-uid="${escapeHtml(u.id)}" data-name="${escapeHtml(u.full_name || "")}" data-hosp="${meta.code}" data-role="${escapeHtml(u.role || "EXECUTIVE")}" data-email="${escapeHtml(u.email || "")}">✏ Edit</button>
                ${isSelf ? `<span style="font-size:11px;color:#94a3b8;align-self:center;">Protected</span>` : `<button class="sar-btn sar-btn-sm sar-usr-del" data-uid="${escapeHtml(u.id)}" data-email="${escapeHtml(u.email || "")}" style="color:#dc2626;border-color:#fecaca;">🗑 Delete</button>`}
              </div>
            </td>
          </tr>`;
      }).join("")
    : `<tr><td colspan="5" class="sar-attention-empty">No users match the current filter.</td></tr>`;

  return `
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:14px;">
      <div style="font-size:13px;color:#475569;font-weight:600;">User &amp; Mobile Executive Accounts (${staff.length})</div>
      <button id="btnUsrToggleCreate" class="sar-btn sar-btn-primary">📱 + Create User / Mobile Login</button>
    </div>

    <div id="sarUsrCreateBox" class="content-card hidden" style="margin-bottom:14px;border-left:4px solid #0d9488;">
      <h3 style="margin:0 0 10px;font-size:14px;">Create User / Mobile Login</h3>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:8px;">
        <select id="inpUsrCreateHosp" class="hummatic-select">${hospOpts}</select>
        <input id="inpUsrCreateName" class="hummatic-input" placeholder="Full Name / Desk Name" />
        <input id="inpUsrCreateEmail" type="email" class="hummatic-input" placeholder="Login Email" />
        <input id="inpUsrCreatePwd" type="text" class="hummatic-input" placeholder="Password (min 6 chars)" value="Santasa@2026!" />
      </div>
      <div style="margin-top:10px;display:flex;gap:8px;">
        <button id="btnUsrSaveCreate" class="sar-btn sar-btn-primary">Create Account</button>
        <button id="btnUsrCancelCreate" class="sar-btn">Cancel</button>
      </div>
    </div>

    <div id="sarUsrEditBox" class="content-card hidden" style="margin-bottom:14px;border-left:4px solid #0891b2;">
      <h3 style="margin:0 0 10px;font-size:14px;">Edit User: <span id="lblUsrEditEmail"></span></h3>
      <input type="hidden" id="inpUsrEditId" />
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:8px;">
        <input id="inpUsrEditName" class="hummatic-input" placeholder="Full Name / Desk Name" />
        <select id="inpUsrEditHosp" class="hummatic-select">${hospOpts}</select>
        <select id="inpUsrEditRole" class="hummatic-select">
          <option value="EXECUTIVE">EXECUTIVE</option>
          <option value="HOSPITAL_ADMIN">HOSPITAL_ADMIN</option>
          <option value="ADMIN">ADMIN</option>
        </select>
        <input id="inpUsrEditPwd" type="text" class="hummatic-input" placeholder="New Password (leave blank to keep)" />
      </div>
      <div style="margin-top:10px;display:flex;gap:8px;">
        <button id="btnUsrSaveEdit" class="sar-btn sar-btn-primary">Save Changes</button>
        <button id="btnUsrCancelEdit" class="sar-btn">Cancel</button>
      </div>
    </div>

    <div class="content-card">
      <div class="table-responsive">
        <table class="hummatic-table">
          <thead><tr><th>User / Email</th><th>Hospital</th><th>Role</th><th>Phone Status</th><th>Actions (CRUD)</th></tr></thead>
          <tbody>${trs}</tbody>
        </table>
      </div>
    </div>`;
}

function renderAuditLogPanel() {
  const logs = filterByScopeAndSearch(
    _state.data.auditLogs,
    (l) => `${l.table_name || ""} ${l.action || ""} ${l.actor_email || ""} ${l.summary || ""}`
  );
  const trs = logs.length
    ? logs.slice(0, 200).map((l) => {
        const meta = getHospitalMeta(l);
        return `
          <tr>
            <td style="font-size:12px;white-space:nowrap;">${escapeHtml(formatDateTime(l.created_at))}</td>
            <td><span class="tenant-pill ${meta.badgeClass}">${meta.code}</span></td>
            <td><strong>${escapeHtml(l.action || "UPDATE")}</strong></td>
            <td style="font-size:12px;">${escapeHtml(l.actor_email || "system")}</td>
            <td style="font-size:12px;">${escapeHtml(l.summary || "—")}</td>
          </tr>`;
      }).join("")
    : `<tr><td colspan="5" class="sar-attention-empty">No audit entries recorded yet.</td></tr>`;

  return `
    <div class="content-card">
      <div class="section-heading-teal"><span class="teal-bar"></span><h2>Audit Trail (${logs.length})</h2></div>
      <div class="table-responsive">
        <table class="hummatic-table">
          <thead><tr><th>Time</th><th>Branch</th><th>Action</th><th>Actor</th><th>Change Summary</th></tr></thead>
          <tbody>${trs}</tbody>
        </table>
      </div>
    </div>`;
}

export async function renderUnifiedAdminCenter(containerEl, options = {}) {
  injectStyles();
  const root =
    typeof containerEl === "string"
      ? document.querySelector(containerEl)
      : containerEl || document.getElementById("adminUnifiedCenterContainer") || document.getElementById("adminReportsContainer");
  if (!root) return null;

  if (options.tab) normalizeUnifiedTab(options.tab);
  else normalizeUnifiedTab(_state.unifiedTab);
  if (options.scope) _state.unifiedScope = options.scope;

  // Show immediate loading skeleton so Admin never sees a blank white page
  if (!root.innerHTML.trim() || (!options.silent && !_state.data.loadedAt)) {
    root.innerHTML = `
      <div class="sar-wrap">
        <div class="sar-hero-bar">
          <div class="sar-hero-brand">🛡 Control Center</div>
          <div style="font-size:13px;color:#cbd5e1;">Loading live hospitals, phones &amp; recordings…</div>
        </div>
        <div class="content-card" style="padding:2.5rem 1.5rem;text-align:center;color:#475569;">
          <div style="font-size:15px;font-weight:600;margin-bottom:4px;">Fetching real-time network status…</div>
          <div style="font-size:12.5px;color:#64748b;">Syncing hospitals, connected mobiles, calls &amp; complaints</div>
        </div>
      </div>
    `;
  }

  await fetchAdminControlCenterData({ force: Boolean(options.force) });

  const devicePhoneSet = getDeviceCallPhoneSet();
  const deviceCalls = _state.unifiedDevice === "ALL"
    ? _state.data.calls
    : _state.data.calls.filter((c) => callMatchesUnifiedDevice(c));
  const deviceLeads = _state.unifiedDevice === "ALL"
    ? _state.data.leads
    : _state.data.leads.filter((l) => leadMatchesUnifiedDevice(l, _state.unifiedDevice, devicePhoneSet));

  const useExactAll = _state.unifiedScope === "ALL" && _state.unifiedDevice === "ALL" && !_state.unifiedSearch.trim();
  const callsCount = useExactAll && typeof _state.counts.calls === "number"
    ? _state.counts.calls
    : filterByScopeAndSearch(deviceCalls, () => "").length;
  const leadsCount = useExactAll && typeof _state.counts.leads === "number"
    ? _state.counts.leads
    : filterByScopeAndSearch(deviceLeads, () => "").length;
  const fupCount = useExactAll && typeof _state.counts.followups === "number"
    ? _state.counts.followups
    : filterByScopeAndSearch(_state.data.followups, () => "").length;
  const remCount = useExactAll && typeof _state.counts.reminders === "number"
    ? _state.counts.reminders
    : filterByScopeAndSearch(_state.data.reminders, () => "").length;
  const recCount = filterByScopeAndSearch(deviceCalls.filter((c) => Boolean(c.recording_url)), () => "").length;
  const phoneMsgCount = useExactAll && typeof _state.counts.deviceMessages === "number"
    ? _state.counts.deviceMessages
    : filterByScopeAndSearch(_state.data.deviceMessages, () => "").length;

  const initialComplaints = getFilteredUnifiedComplaints();
  const activeComplaintsCount = countActiveComplaints(initialComplaints);
  const critComplaints = activeComplaintsCount > 0 ? initialComplaints.filter((c) => c.severity === "critical").length : 0;

  const hospOpts = [
    `<option value="ALL" ${_state.unifiedScope === "ALL" ? "selected" : ""}>🌐 All 4 Hospitals</option>`,
    ...HOSPITAL_CODES.map(
      (c) => `<option value="${c}" ${_state.unifiedScope === c ? "selected" : ""}>${c} — ${escapeHtml(HOSPITALS[c].name)}</option>`
    ),
  ].join("");

  const scopedHbs = (Array.isArray(_state.data?.deviceHeartbeats) ? _state.data.deviceHeartbeats : [])
    .filter((hb) => _state.unifiedScope === "ALL" || resolveHospitalCode(hb) === _state.unifiedScope);
  const deviceOpts = [
    `<option value="ALL" ${_state.unifiedDevice === "ALL" ? "selected" : ""}>📱 All Mobiles</option>`,
    ...scopedHbs.map((hb) => {
      const id = String(hb.device_id || "").trim();
      const label = getDeviceDisplayName(hb) || (id ? id.slice(0, 8) : "Phone");
      const code = resolveHospitalCode(hb);
      return `<option value="${escapeHtml(id)}" ${_state.unifiedDevice === id ? "selected" : ""}>${escapeHtml(label)} (${code})</option>`;
    }),
  ].join("");

  const tabs = [
    { id: "overview", label: "🌐 Overview" },
    {
      id: "complaints",
      label: "🚨 Complaints",
      count: activeComplaintsCount > 0 ? activeComplaintsCount : undefined,
      badgeClass: critComplaints > 0 ? "sar-badge-crit" : activeComplaintsCount > 0 ? "sar-badge-warn" : "",
    },
    { id: "calls-hub", label: "📞 Calls & Rec", count: callsCount },
    { id: "leads-hub", label: "🎯 Leads & Meta" },
    { id: "reports-hub", label: "📊 Reports" },
    { id: "admin-hub", label: "⚙ Manage" },
  ];

  const tabsHtml = tabs
    .map(
      (t) => `<button class="sar-tab-btn ${_state.unifiedTab === t.id ? "active" : ""}" data-sar-utab="${t.id}">${t.label}${typeof t.count === "number" ? ` <span class="sar-badge-count ${t.badgeClass || ""}">${t.count}</span>` : ""}</button>`
    )
    .join("");

  root.innerHTML = `
    <div class="sar-wrap">
      <div class="sar-hero-bar">
        <div class="sar-hero-brand">🛡 Control Center</div>
        <div class="sar-btn-group">${tabsHtml}</div>
      </div>
      <div class="sar-toolbar" style="justify-content:flex-end;">
        <div class="sar-controls" style="width:100%;justify-content:flex-start;">
          <input id="sarUnifiedSearch" type="text" class="hummatic-input" placeholder="Search name, phone, status..." value="${escapeHtml(_state.unifiedSearch)}" style="width:210px;" />
          <select id="sarUnifiedScope" class="hummatic-select" style="width:200px;">${hospOpts}</select>
          <select id="sarUnifiedDevice" class="hummatic-select" style="width:200px;">${deviceOpts}</select>
          <span class="badge-pill completed" title="Supabase Realtime auto-refresh active">🟢 Live</span>
          <button id="sarUnifiedRefresh" class="sar-btn">↻ Refresh</button>
        </div>
      </div>
      <div id="sarSlaBanner">${renderSlaBannerHtml(initialComplaints)}</div>
      <div id="sarUnifiedPanelBody"></div>
    </div>
  `;

  const bodyEl = root.querySelector("#sarUnifiedPanelBody");

  const renderUnifiedBody = () => {
    let reportObj = null;
    normalizeUnifiedTab(_state.unifiedTab);

    if (_state.unifiedTab === "overview") {
      bodyEl.innerHTML = renderNetworkOverviewPanel();
    } else if (_state.unifiedTab === "complaints") {
      const complaints = getFilteredUnifiedComplaints();
      bodyEl.innerHTML = renderComplaintsPanel({
        complaints,
        activeFilter: _state.complaintsFilter || "all",
      });
      bindComplaintsEvents(bodyEl, {
        complaints,
        onFilterChange: (nextFilter) => {
          _state.complaintsFilter = nextFilter || "all";
          renderUnifiedBody();
        },
        onResolutionChange: () => renderUnifiedAdminCenter(root, { force: false }),
        onOpenCalls: (hospCode) => {
          if (hospCode) {
            _state.unifiedScope = hospCode;
            _state.reportScope = hospCode;
          }
          _state.unifiedTab = "calls-hub";
          _state.callsSubTab = "calls";
          renderUnifiedAdminCenter(root);
        },
        onToast: notify,
      });
    } else if (_state.unifiedTab === "calls-hub") {
      const subPills = renderSubPillsHtml(
        "callsSubTab",
        [
          { id: "calls", label: "All Calls" },
          { id: "recordings", label: "Recordings", count: recCount },
          { id: "phone-tracker", label: "Phone Tracker", count: phoneMsgCount },
        ],
        _state.callsSubTab
      );
      if (_state.callsSubTab === "recordings") {
        bodyEl.innerHTML = subPills + renderUnifiedCallsPanel(true);
      } else if (_state.callsSubTab === "phone-tracker") {
        bodyEl.innerHTML = subPills + renderPhoneTrackerPanel();
      } else {
        bodyEl.innerHTML = subPills + renderUnifiedCallsPanel(false);
      }
    } else if (_state.unifiedTab === "leads-hub") {
      const subPills = renderSubPillsHtml(
        "leadsSubTab",
        [
          { id: "meta-ads", label: "Meta Ads & Reports" },
          { id: "leads", label: "All Leads", count: leadsCount },
        ],
        _state.leadsSubTab
      );
      if (_state.leadsSubTab === "leads") {
        bodyEl.innerHTML = subPills + renderUnifiedLeadsPanel();
      } else {
        // Lazy-load full Santasa Meta Ads dataset only when Admin opens Meta Ads tab
        if (!_state.data.metaLeads && !_state.metaLeadsLoading) {
          _state.metaLeadsLoading = true;
          fetchAllSantasaLeads().then((rows) => {
            if (Array.isArray(rows) && rows.length > 0) _state.data.metaLeads = rows;
          }).catch(() => {}).finally(() => {
            _state.metaLeadsLoading = false;
            if (_state.unifiedTab === "leads-hub" && _state.leadsSubTab === "meta-ads") {
              renderUnifiedBody();
            }
          });
        }
        const metaLeadsSource = _state.data.metaLeads || _state.data.leads;
        const metaPhoneSet = getDeviceCallPhoneSet();
        const filteredMetaLeads = _state.unifiedDevice === "ALL"
          ? metaLeadsSource
          : metaLeadsSource.filter((l) => leadMatchesUnifiedDevice(l, _state.unifiedDevice, metaPhoneSet));
        const filteredMetaCalls = _state.unifiedDevice === "ALL"
          ? _state.data.calls
          : _state.data.calls.filter((c) => callMatchesUnifiedDevice(c));
        bodyEl.innerHTML = subPills + renderMetaAdsPanel({
          leads: filteredMetaLeads,
          calls: filteredMetaCalls,
          search: _state.unifiedSearch,
        });
        bindMetaAdsEvents(bodyEl, {
          leads: filteredMetaLeads,
          calls: filteredMetaCalls,
          onRefresh: (force) => (force ? renderUnifiedAdminCenter(root, { force: true }) : renderUnifiedBody()),
          onToast: notify,
          onWhatsApp: (item) => triggerWhatsApp(item),
          onOpenReminders: (payload) => {
            if (typeof window.openRemindersForLead === "function") {
              window.openRemindersForLead(payload);
            } else {
              window.location.hash = "#/reminders";
            }
          },
        });
      }
    } else if (_state.unifiedTab === "reports-hub") {
      const subPills = renderSubPillsHtml(
        "reportsSubTab",
        [
          { id: "reports", label: "Summary" },
          { id: "eod-report", label: "EOD Report" },
        ],
        _state.reportsSubTab
      );
      if (_state.reportsSubTab === "eod-report") {
        bodyEl.innerHTML = subPills + renderEodReportPanel();
      } else {
        _state.reportScope = _state.unifiedScope;
        reportObj = computeHospitalReport({ period: _state.reportPeriod, scope: _state.reportScope });
        bodyEl.innerHTML = subPills + renderReportsMarkup(reportObj);
        bindReportEvents(bodyEl, reportObj);
      }
    } else if (_state.unifiedTab === "admin-hub") {
      const subPills = renderSubPillsHtml(
        "adminSubTab",
        [
          { id: "users", label: "Users" },
          { id: "followups", label: "Follow-ups", count: fupCount },
          { id: "reminders", label: "Reminders", count: remCount },
          { id: "audit-log", label: "Audit Log" },
        ],
        _state.adminSubTab
      );
      if (_state.adminSubTab === "followups") {
        bodyEl.innerHTML = subPills + renderUnifiedFollowupsPanel();
      } else if (_state.adminSubTab === "reminders") {
        bodyEl.innerHTML = subPills + renderUnifiedRemindersPanel();
      } else if (_state.adminSubTab === "audit-log") {
        bodyEl.innerHTML = subPills + renderAuditLogPanel();
      } else {
        bodyEl.innerHTML = subPills + renderUsersCrudPanel();
      }
    }

    bodyEl.querySelectorAll("[data-sar-subtab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const groupKey = btn.getAttribute("data-sar-subgroup");
        const nextSub = btn.getAttribute("data-sar-subtab");
        if (groupKey && nextSub) {
          _state[groupKey] = nextSub;
          renderUnifiedBody();
        }
      });
    });

    // Single-active-audio guard + error fallback across Admin panel
    bodyEl.querySelectorAll("audio.sar-audio-player").forEach((aud) => {
      aud.addEventListener("play", () => {
        document.querySelectorAll("audio").forEach((other) => {
          if (other !== aud && !other.paused) other.pause();
        });
      });
    });
    // Bind inline row actions
    bodyEl.querySelectorAll(".sar-u-dial").forEach((btn) => {
      btn.addEventListener("click", () => dialNumber(btn.getAttribute("data-phone")));
    });
    bodyEl.querySelectorAll(".sar-u-lead").forEach((btn) => {
      btn.addEventListener("click", () =>
        triggerOpenLead({
          leadId: btn.getAttribute("data-lead") || null,
          phone: btn.getAttribute("data-phone") || "",
        })
      );
    });
    bodyEl.querySelectorAll(".sar-u-wa").forEach((btn) => {
      btn.addEventListener("click", () => {
        const isRec = btn.getAttribute("data-kind") === "rec";
        const list = filterByScopeAndSearch(_state.data.calls.filter((c) => callMatchesUnifiedDevice(c)), (c) => `${c.patient_name || ""} ${c.phone_number || ""} ${c.status || ""}`);
        const filtered = isRec ? list.filter((c) => Boolean(c.recording_url)) : list;
        const c = filtered[Number(btn.getAttribute("data-idx"))];
        if (c) {
          triggerWhatsApp({
            leadId: c.lead_id,
            patientName: c.patient_name || "Patient",
            phone: c.phone_number,
            hospitalCode: resolveHospitalCode(c),
          });
        }
      });
    });
    bodyEl.querySelectorAll(".sar-u-dl").forEach((btn) => {
      btn.addEventListener("click", () => {
        const isRec = btn.getAttribute("data-kind") === "rec";
        const list = filterByScopeAndSearch(_state.data.calls.filter((c) => callMatchesUnifiedDevice(c)), (c) => `${c.patient_name || ""} ${c.phone_number || ""} ${c.status || ""}`);
        const filtered = isRec ? list.filter((c) => Boolean(c.recording_url)) : list;
        const idx = Number(btn.getAttribute("data-idx"));
        if (filtered[idx]) downloadSingleRecording(filtered[idx], idx);
      });
    });
    bodyEl.querySelector("#sarRecSelectAll")?.addEventListener("change", (e) => {
      const checked = e.target.checked;
      bodyEl.querySelectorAll(".sar-rec-chk").forEach((cb) => {
        cb.checked = checked;
      });
    });
    bodyEl.querySelector("#sarBulkDlSelectedBtn")?.addEventListener("click", () => {
      const list = filterByScopeAndSearch(_state.data.calls.filter((c) => callMatchesUnifiedDevice(c)), (c) => `${c.patient_name || ""} ${c.phone_number || ""} ${c.status || ""}`).filter((c) => Boolean(c.recording_url));
      const selected = [];
      bodyEl.querySelectorAll(".sar-rec-chk:checked").forEach((cb) => {
        const c = list[Number(cb.getAttribute("data-idx"))];
        if (c) selected.push(c);
      });
      downloadBulkRecordingsZip(selected, _state.unifiedScope, bodyEl.querySelector("#sarBulkDlStatus"));
    });
    bodyEl.querySelector("#sarBulkDlAllBtn")?.addEventListener("click", () => {
      const list = filterByScopeAndSearch(_state.data.calls.filter((c) => callMatchesUnifiedDevice(c)), (c) => `${c.patient_name || ""} ${c.phone_number || ""} ${c.status || ""}`)
        .filter((c) => Boolean(c.recording_url))
        .slice(0, 150);
      downloadBulkRecordingsZip(list, _state.unifiedScope, bodyEl.querySelector("#sarBulkDlStatus"));
    });
    bodyEl.querySelectorAll(".sar-u-wa-lead").forEach((btn) => {
      btn.addEventListener("click", () => {
        const l = _state.data.leads.find((x) => String(x.id) === btn.getAttribute("data-lead"));
        if (l) triggerWhatsApp(l);
      });
    });
    bodyEl.querySelectorAll(".sar-u-wa-rem").forEach((btn) => {
      btn.addEventListener("click", () => {
        const r = _state.data.reminders.find((x) => String(x.id) === btn.getAttribute("data-rem"));
        if (r) triggerWhatsApp(r);
      });
    });
    bodyEl.querySelectorAll(".sar-pt-wa").forEach((btn) => {
      btn.addEventListener("click", () => {
        triggerWhatsApp({
          phone: btn.getAttribute("data-phone") || "",
          patientName: btn.getAttribute("data-name") || "Patient",
          hospitalCode: btn.getAttribute("data-hosp") || "SSM",
        });
      });
    });
    bodyEl.querySelector("#sarPtHospital")?.addEventListener("change", (e) => {
      _state.unifiedScope = e.target.value || "ALL";
      _state.reportScope = _state.unifiedScope;
      _state.phoneTrackerDevice = "ALL";
      renderUnifiedAdminCenter(root);
    });
    bodyEl.querySelector("#sarPtDevice")?.addEventListener("change", (e) => {
      _state.phoneTrackerDevice = e.target.value || "ALL";
      renderUnifiedBody();
    });
    bodyEl.querySelectorAll("[data-pt-chan]").forEach((el) => {
      el.addEventListener("click", () => {
        _state.phoneTrackerChannel = el.getAttribute("data-pt-chan") || "calls";
        renderUnifiedBody();
      });
    });
    bodyEl.querySelectorAll("[data-eod-view]").forEach((btn) => {
      btn.addEventListener("click", () => {
        _state.eodSectionFilter = btn.getAttribute("data-eod-view") || "all";
        renderUnifiedBody();
      });
    });
    bodyEl.querySelectorAll(".eod-tenant-row").forEach((row) => {
      row.addEventListener("click", () => {
        const hCode = row.getAttribute("data-eod-hosp") || "ALL";
        _state.unifiedScope = hCode;
        _state.reportScope = hCode;
        _state.phoneTrackerDevice = "ALL";
        _state.unifiedTab = "phone-tracker";
        renderUnifiedAdminCenter(root);
      });
    });
    bodyEl.querySelector("#sarEodExportCsv")?.addEventListener("click", () => {
      const periods = ["daily", "weekly", "monthly"];
      const lines = ["Period,Hospital,Name,Phones,Calls,Incoming,Outgoing,Missed,Recorded,Connected,WA_Recv,WA_Replied,WA_NoReply,SMS_Recv,SMS_Sent,Mail_Recv,Mail_NoReply,New_Leads,Followups_Taken"];
      periods.forEach((p) => {
        const d = computeEodPeriodData(p, _state.unifiedScope);
        d.rows.forEach((r) => {
          lines.push([p.toUpperCase(), r.code, r.name, r.connectedDevices, r.totalCalls, r.incoming, r.outgoing, r.missedCalls, r.recordedCalls, r.connectedCalls, r.waRecv, r.waReplied, r.waNoReply, r.smsRecv, r.smsSent, r.mailRecv, r.mailNoReply, r.newLeads, r.followupsTaken].map(csvCell).join(","));
        });
      });
      const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `santasa-eod-report-${_state.unifiedScope.toLowerCase()}-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      notify("Exported EOD Report CSV (Day + Week + Month)", "success");
    });
    bodyEl.querySelector("#sarEodPrint")?.addEventListener("click", () => {
      window.print();
    });
    bodyEl.querySelector("#btnToggleNewHospForm")?.addEventListener("click", () => {
      bodyEl.querySelector("#sarNewHospitalBox")?.classList.toggle("hidden");
      bodyEl.querySelector("#sarNewMobileBox")?.classList.add("hidden");
    });
    bodyEl.querySelector("#btnCancelNewHospital")?.addEventListener("click", () => {
      bodyEl.querySelector("#sarNewHospitalBox")?.classList.add("hidden");
    });
    bodyEl.querySelector("#btnToggleNewMobileForm")?.addEventListener("click", () => {
      bodyEl.querySelector("#sarNewMobileBox")?.classList.toggle("hidden");
      bodyEl.querySelector("#sarNewHospitalBox")?.classList.add("hidden");
    });
    bodyEl.querySelector("#btnCancelNewMobile")?.addEventListener("click", () => {
      bodyEl.querySelector("#sarNewMobileBox")?.classList.add("hidden");
    });
    bodyEl.querySelector("#btnSaveNewHospital")?.addEventListener("click", async () => {
      const code = bodyEl.querySelector("#inpNewHospCode")?.value?.trim();
      const name = bodyEl.querySelector("#inpNewHospName")?.value?.trim();
      const city = bodyEl.querySelector("#inpNewHospCity")?.value?.trim();
      const phone = bodyEl.querySelector("#inpNewHospPhone")?.value?.trim();
      if (!code || !name) {
        notify("Enter hospital code and full name.", "error");
        return;
      }
      const { data, error } = await supabase.rpc("admin_create_hospital", {
        p_code: code, p_name: name, p_city: city || "Hassan", p_phone: phone || null, p_address: null,
      });
      if (error || !data?.ok) {
        notify(error?.message || data?.error || "Failed to create hospital", "error");
        return;
      }
      notify(`Hospital ${data.code} (${data.name}) created!`, "success");
      renderUnifiedAdminCenter(root, { force: true });
    });
    bodyEl.querySelector("#btnSaveNewMobile")?.addEventListener("click", async () => {
      const hospitalCode = bodyEl.querySelector("#inpNewMobHosp")?.value || "SSM";
      const fullName = bodyEl.querySelector("#inpNewMobName")?.value?.trim();
      const email = bodyEl.querySelector("#inpNewMobEmail")?.value?.trim();
      const password = bodyEl.querySelector("#inpNewMobPwd")?.value?.trim();
      if (!fullName || !email || !password) {
        notify("Enter mobile name, email, and password.", "error");
        return;
      }
      const { data, error } = await supabase.rpc("admin_create_mobile_account", {
        p_email: email, p_password: password, p_full_name: fullName, p_hospital_code: hospitalCode,
      });
      if (error || !data?.ok) {
        notify(error?.message || data?.error || "Failed to create mobile account", "error");
        return;
      }
      notify(`Mobile account ready: ${data.email} (${data.hospital_code})`, "success");
      renderUnifiedAdminCenter(root, { force: true });
    });
    bodyEl.querySelectorAll(".sar-ov-open-mobile").forEach((btn) => {
      btn.addEventListener("click", () => {
        const h = btn.getAttribute("data-hosp") || "ALL";
        const k = btn.getAttribute("data-key") || "ALL";
        _state.unifiedScope = h;
        _state.reportScope = h;
        _state.phoneTrackerDevice = k;
        _state.phoneTrackerChannel = "calls";
        _state.unifiedTab = "phone-tracker";
        renderUnifiedAdminCenter(root);
      });
    });
    bodyEl.querySelectorAll(".sar-ov-open-hosp").forEach((btn) => {
      btn.addEventListener("click", () => {
        const h = btn.getAttribute("data-hosp") || "ALL";
        _state.unifiedScope = h;
        _state.reportScope = h;
        _state.phoneTrackerDevice = "ALL";
        _state.unifiedTab = "phone-tracker";
        renderUnifiedAdminCenter(root);
      });
    });
    bodyEl.querySelector("#btnUsrToggleCreate")?.addEventListener("click", () => {
      bodyEl.querySelector("#sarUsrCreateBox")?.classList.toggle("hidden");
      bodyEl.querySelector("#sarUsrEditBox")?.classList.add("hidden");
    });
    bodyEl.querySelector("#btnUsrCancelCreate")?.addEventListener("click", () => {
      bodyEl.querySelector("#sarUsrCreateBox")?.classList.add("hidden");
    });
    bodyEl.querySelector("#btnUsrSaveCreate")?.addEventListener("click", async () => {
      const hosp = bodyEl.querySelector("#inpUsrCreateHosp")?.value || "SSM";
      const name = bodyEl.querySelector("#inpUsrCreateName")?.value?.trim();
      const email = bodyEl.querySelector("#inpUsrCreateEmail")?.value?.trim();
      const pwd = bodyEl.querySelector("#inpUsrCreatePwd")?.value?.trim();
      if (!name || !email || !pwd) {
        notify("Enter name, email, and password.", "error");
        return;
      }
      const { data, error } = await supabase.rpc("admin_create_mobile_account", {
        p_email: email, p_password: pwd, p_full_name: name, p_hospital_code: hosp,
      });
      if (error || !data?.ok) {
        notify(error?.message || data?.error || "Failed to create user", "error");
        return;
      }
      notify(`Created user ${data.email} (${data.hospital_code})`, "success");
      renderUnifiedAdminCenter(root, { force: true });
    });
    bodyEl.querySelectorAll(".sar-usr-edit").forEach((btn) => {
      btn.addEventListener("click", () => {
        bodyEl.querySelector("#sarUsrCreateBox")?.classList.add("hidden");
        bodyEl.querySelector("#sarUsrEditBox")?.classList.remove("hidden");
        bodyEl.querySelector("#inpUsrEditId").value = btn.getAttribute("data-uid") || "";
        bodyEl.querySelector("#lblUsrEditEmail").textContent = btn.getAttribute("data-email") || "";
        bodyEl.querySelector("#inpUsrEditName").value = btn.getAttribute("data-name") || "";
        bodyEl.querySelector("#inpUsrEditHosp").value = btn.getAttribute("data-hosp") || "SSM";
        bodyEl.querySelector("#inpUsrEditRole").value = btn.getAttribute("data-role") || "EXECUTIVE";
        bodyEl.querySelector("#inpUsrEditPwd").value = "";
      });
    });
    bodyEl.querySelector("#btnUsrCancelEdit")?.addEventListener("click", () => {
      bodyEl.querySelector("#sarUsrEditBox")?.classList.add("hidden");
    });
    bodyEl.querySelector("#btnUsrSaveEdit")?.addEventListener("click", async () => {
      const uid = bodyEl.querySelector("#inpUsrEditId")?.value;
      const name = bodyEl.querySelector("#inpUsrEditName")?.value?.trim();
      const hosp = bodyEl.querySelector("#inpUsrEditHosp")?.value || "SSM";
      const role = bodyEl.querySelector("#inpUsrEditRole")?.value || "EXECUTIVE";
      const pwd = bodyEl.querySelector("#inpUsrEditPwd")?.value?.trim() || null;
      if (!uid || !name) {
        notify("Enter a valid name.", "error");
        return;
      }
      const { data, error } = await supabase.rpc("admin_update_mobile_account", {
        p_user_id: uid, p_full_name: name, p_hospital_code: hosp, p_role: role, p_new_password: pwd,
      });
      if (error || !data?.ok) {
        notify(error?.message || data?.error || "Failed to update user", "error");
        return;
      }
      // Keep device_heartbeats.desk_label synced with renamed profile name
      const editedEmail = String(data.email || bodyEl.querySelector("#inpUsrEditEmail")?.value || "").trim();
      if (editedEmail) {
        await supabase.from("device_heartbeats").update({ desk_label: name }).ilike("executive_email", editedEmail);
      }
      notify(`Updated ${data.full_name} (${data.hospital_code})`, "success");
      renderUnifiedAdminCenter(root, { force: true });
    });
    bodyEl.querySelectorAll(".sar-usr-del").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const uid = btn.getAttribute("data-uid");
        const email = btn.getAttribute("data-email") || "this user";
        if (!uid) return;
        if (!window.confirm(`Delete user ${email}? This removes their login and device link permanently.`)) return;
        const { data, error } = await supabase.rpc("admin_delete_mobile_account", { p_user_id: uid });
        if (error || !data?.ok) {
          notify(error?.message || data?.error || "Failed to delete user", "error");
          return;
        }
        notify(`Deleted user ${email}`, "success");
        renderUnifiedAdminCenter(root, { force: true });
      });
    });
    return reportObj;
  };

  const reportObj = renderUnifiedBody();

  // Bind unified shell events
  root.querySelectorAll("[data-sar-utab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      normalizeUnifiedTab(btn.getAttribute("data-sar-utab") || "overview");
      renderUnifiedAdminCenter(root);
    });
  });

  root.querySelectorAll("[data-sla-jump]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.getAttribute("data-sla-jump");
      if (target === "whatsapp") {
        normalizeUnifiedTab("phone-tracker");
        _state.phoneTrackerChannel = "whatsapp";
      } else {
        normalizeUnifiedTab(target || "reports");
      }
      renderUnifiedAdminCenter(root);
    });
  });

  root.querySelector("#sarUnifiedScope")?.addEventListener("change", (e) => {
    if (_searchDebounceTimer) {
      clearTimeout(_searchDebounceTimer);
      _searchDebounceTimer = null;
    }
    _state.unifiedScope = e.target.value || "ALL";
    _state.unifiedDevice = "ALL";
    _state.reportScope = _state.unifiedScope;
    renderUnifiedAdminCenter(root);
  });

  root.querySelector("#sarUnifiedDevice")?.addEventListener("change", (e) => {
    if (_searchDebounceTimer) {
      clearTimeout(_searchDebounceTimer);
      _searchDebounceTimer = null;
    }
    _state.unifiedDevice = e.target.value || "ALL";
    renderUnifiedAdminCenter(root);
  });

  root.querySelector("#sarUnifiedSearch")?.addEventListener("input", (e) => {
    const inputEl = e.target;
    const selStart = inputEl.selectionStart;
    const selEnd = inputEl.selectionEnd;
    _state.unifiedSearch = inputEl.value || "";
    if (_searchDebounceTimer) clearTimeout(_searchDebounceTimer);
    _searchDebounceTimer = setTimeout(() => {
      _searchDebounceTimer = null;
      if (!document.body.contains(root)) return;
      const wasFocused = document.activeElement === inputEl;
      renderUnifiedBody();
      if (wasFocused) {
        const nextInput = root.querySelector("#sarUnifiedSearch");
        if (nextInput) {
          nextInput.focus({ preventScroll: true });
          if (typeof selStart === "number" && typeof selEnd === "number") {
            try {
              nextInput.setSelectionRange(selStart, selEnd);
            } catch (_) {}
          }
        }
      }
    }, 220);
  });

  root.querySelector("#sarUnifiedRefresh")?.addEventListener("click", () => {
    if (_searchDebounceTimer) {
      clearTimeout(_searchDebounceTimer);
      _searchDebounceTimer = null;
    }
    renderUnifiedAdminCenter(root, { force: true });
  });

  ensureAdminRealtime(root);

  return reportObj;
}

export function initAdminReports(options = {}) {
  if (typeof options.onOpenLead === "function") _callbacks.onOpenLead = options.onOpenLead;
  if (typeof options.onOpenLeadCreate === "function") _callbacks.onOpenLeadCreate = options.onOpenLeadCreate;
  if (typeof options.onToast === "function") _callbacks.onToast = options.onToast;
  if (typeof options.getCurrentUser === "function") _callbacks.getCurrentUser = options.getCurrentUser;
  if (options.data) setAdminData(options.data);
  injectStyles();
  return SantasaAdminReports;
}

export const SantasaAdminReports = {
  HOSPITALS,
  HOSPITAL_CODES,
  resolveHospitalCode,
  getHospitalMeta,
  setAdminData,
  fetchAdminControlCenterData,
  computeHospitalReport,
  exportReportCsv,
  printReport,
  renderAdminReports,
  renderUnifiedAdminCenter,
  getDeviceHeartbeats: () => (Array.isArray(_state.data?.deviceHeartbeats) ? _state.data.deviceHeartbeats : []),
  initAdminReports,
};

if (typeof window !== "undefined") {
  window.SantasaAdminReports = SantasaAdminReports;
}

export default SantasaAdminReports;
