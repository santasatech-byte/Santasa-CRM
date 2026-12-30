/**
 * Santasa Hospital CRM — Reminders, Persistent Missed-Call Alerts & Personal WhatsApp Composer
 * Multi-tenant support: SSM, SHH, SMH, EDC (+ Super Admin ALL view)
 */
import { supabase } from "./supabase.js";

export const HOSPITAL_INFO = {
  SSM: {
    code: "SSM",
    id: "hosp-ssm-c13526e4",
    name: "SSM Multi Speciality Hospital, Hassan",
    city: "Hassan",
    location: "SSM Multi Speciality Hospital, Hassan",
    address: "Opposite Shankar Mutt Road, Krishnaraja Pura, Hassan, Karnataka 573201",
    helpline: "091871 48734",
    hours: "Open 24 hours",
    website: "https://ssmhospital.in/",
  },
  SHH: {
    code: "SHH",
    id: "hosp-shh-fd72cfcc",
    name: "Santasa IVF Centre, Hassan",
    city: "Hassan",
    location: "Santasa IVF Centre, Hassan",
    address: "1st Floor, Shri Venkatadri 3rd, Ayyappa Swamy Temple Rd, next to Reliance Mart, Krishnaraja Pura, Hassan, Karnataka 573201",
    helpline: "096200 99969",
    hours: "Open · Closes 12 AM",
    website: "https://www.santasafertility.com/",
  },
  SMH: {
    code: "SMH",
    id: "hosp-smh-42546563",
    name: "Santasa Fertility & IVF, Mysore",
    city: "Mysore",
    location: "Santasa Fertility & IVF, Mysore",
    address: "963/1A, New Kanthraju Urs Road, Vedanta Hemmige Circle, opp. Rasik Honda Showroom, Lakshmipuram, Mysuru, Karnataka 570004",
    helpline: "096200 99936",
    hours: "Open · Closes 7:30 PM",
    website: "https://www.santasafertility.com/",
  },
  EDC: {
    code: "EDC",
    id: "hosp-edc-7a8b9c0d",
    name: "Expert Diagnostic Center",
    city: "Hassan",
    location: "Expert Diagnostic Center, Hassan",
    address: "2444+2JW, Krishnaraja Pura, Hassan, Karnataka 573201",
    helpline: "096060 79383",
    hours: "Open 24 hours",
    website: "http://expertdiagnostic.in/",
  },
};

// Runtime context (wired by app.js via initReminders or window fallbacks)
let ctx = {
  getCurrentUser: () => window.currentUser || null,
  getCurrentHospital: () => window.currentHospital || "SSM",
  openLead: (leadId) => {
    if (typeof window.openUpdateClientLead === "function") {
      window.openUpdateClientLead(leadId);
    }
  },
  switchTab: (tab) => {
    if (typeof window.switchTab === "function") {
      window.switchTab(tab);
    }
  },
  showToast: (msg, type = "info") => {
    if (typeof window.showToast === "function") {
      window.showToast(msg, type);
    } else {
      console.log(`[${type}] ${msg}`);
    }
  },
  dialNumber: (phone) => {
    const clean = normalizePhone10(phone);
    if (!clean) return;
    window.open(`tel:+91${clean}`, "_self");
  },
  onCountChange: null,
};

// Module state
let activeRemindersTab = "missed_call"; // missed_call | followup | appointment | completed
let activeAdminHospFilter = "ALL";
let activeSearchQuery = "";
let cachedReminders = [];
let alertIntervalId = null;
let lastBrowserAlertAt = new Map(); // reminderId -> timestamp
let snoozedUntil = 0;
let realtimeChannel = null;
let activeWaContext = null;

// =============================================================
// Utilities
// =============================================================
function escapeHtml(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function getHospitalMeta(codeOrId) {
  if (!codeOrId) return HOSPITAL_INFO.SSM;
  const upper = String(codeOrId).toUpperCase();
  if (HOSPITAL_INFO[upper]) return HOSPITAL_INFO[upper];
  const byId = Object.values(HOSPITAL_INFO).find((h) => h.id === codeOrId);
  return byId || HOSPITAL_INFO.SSM;
}

export function normalizePhone10(phone) {
  if (!phone) return "";
  const digits = String(phone).replace(/\D/g, "");
  if (digits.length === 10) return digits;
  if (digits.length > 10) return digits.slice(-10);
  return digits;
}

function isSuperAdminUser(user) {
  const role = (user?.role || "").toUpperCase();
  return role === "SUPER_ADMIN" || role === "ADMIN";
}

function getEffectiveHospitalCode() {
  const user = ctx.getCurrentUser();
  const hosp = ctx.getCurrentHospital();
  if (isSuperAdminUser(user)) {
    return hosp || "ALL";
  }
  return hosp || user?.hospital_code || "SSM";
}

function formatDateTimeDisplay(isoOrDate) {
  if (!isoOrDate) return "—";
  const d = new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return "—";
  const datePart = d.toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
  const timePart = d.toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
  return `${datePart}, ${timePart}`;
}

function formatPickerDateTime(dateStr, timeStr) {
  if (!dateStr && !timeStr) return "as scheduled";
  let dateLabel = "";
  if (dateStr) {
    const [y, m, d] = dateStr.split("-").map(Number);
    const dt = new Date(y, (m || 1) - 1, d || 1);
    dateLabel = dt.toLocaleDateString("en-IN", {
      weekday: "short",
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
  }
  let timeLabel = "";
  if (timeStr) {
    const [hh, mm] = timeStr.split(":").map(Number);
    const dt = new Date();
    dt.setHours(hh || 0, mm || 0, 0, 0);
    timeLabel = dt.toLocaleTimeString("en-IN", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });
  }
  if (dateLabel && timeLabel) return `${dateLabel} at ${timeLabel}`;
  return dateLabel || timeLabel;
}

function playGentleChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ac = new AudioCtx();
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(880, ac.currentTime);
    osc.frequency.exponentialRampToValueAtTime(660, ac.currentTime + 0.18);
    gain.gain.setValueAtTime(0.08, ac.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + 0.25);
    osc.connect(gain);
    gain.connect(ac.destination);
    osc.start();
    osc.stop(ac.currentTime + 0.25);
  } catch {
    // Audio playback may be blocked prior to user gesture
  }
}

// =============================================================
// Initialization & Realtime
// =============================================================
export function initReminders(options = {}) {
  ctx = { ...ctx, ...options };
  const user = ctx.getCurrentUser();
  if (isSuperAdminUser(user)) {
    activeAdminHospFilter = "ALL";
  } else if (user?.hospital_code) {
    activeAdminHospFilter = user.hospital_code;
  }
  injectStylesOnce();
}

export function subscribeRemindersRealtime(onUpdate) {
  if (realtimeChannel) {
    try {
      supabase.removeChannel(realtimeChannel);
    } catch {
      // ignore
    }
  }
  realtimeChannel = supabase
    .channel("santasa-reminders-live")
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "reminders" },
      async (payload) => {
        await checkPersistentReminders({ silentIfUnchanged: false });
        const container = document.getElementById("remindersView");
        if (container && !container.classList.contains("hidden")) {
          await renderRemindersView(container);
        }
        if (typeof onUpdate === "function") onUpdate(payload);
      }
    )
    .subscribe();

  return realtimeChannel;
}

// =============================================================
// Data Queries
// =============================================================
export function setRemindersFilter({ tab = null, search = null, hospitalCode = null } = {}) {
  if (tab && ["missed_call", "followup", "appointment", "completed"].includes(tab)) {
    activeRemindersTab = tab;
  }
  if (search !== null && search !== undefined) {
    activeSearchQuery = String(search);
  }
  if (hospitalCode) {
    activeAdminHospFilter = String(hospitalCode).toUpperCase();
  }
}

export async function fetchReminders({ hospitalCode = null, limit = 2000 } = {}) {
  const user = ctx.getCurrentUser();
  const isAdmin = isSuperAdminUser(user);
  const targetCode = hospitalCode || (isAdmin ? activeAdminHospFilter : getEffectiveHospitalCode());

  let query = supabase
    .from("reminders")
    .select("*")
    .order("due_at", { ascending: true, nullsFirst: false })
    .order("created_at", { ascending: false })
    .limit(limit);

  if (!isAdmin || (targetCode && targetCode !== "ALL")) {
    const code = targetCode && targetCode !== "ALL" ? targetCode : getEffectiveHospitalCode();
    query = query.eq("hospital_code", code);
  }

  const { data, error } = await query;
  if (error) {
    console.warn("Failed to fetch reminders:", error);
    return [];
  }
  cachedReminders = Array.isArray(data) ? data : [];
  return cachedReminders;
}

export function computeReminderBuckets(reminders = cachedReminders) {
  const now = Date.now();
  const missedCalls = [];
  const needFollowup = [];
  const appointments = [];
  const completed = [];

  for (const r of reminders) {
    if (r.status === "completed" || r.status === "dismissed") {
      completed.push(r);
      continue;
    }
    if (r.reminder_type === "missed_call") {
      missedCalls.push(r);
    } else if (r.reminder_type === "appointment") {
      appointments.push(r);
    } else {
      needFollowup.push(r);
    }
  }

  // Sort completed by completed_at desc
  completed.sort((a, b) => {
    const ta = new Date(a.completed_at || a.updated_at || a.created_at || 0).getTime();
    const tb = new Date(b.completed_at || b.updated_at || b.created_at || 0).getTime();
    return tb - ta;
  });

  const overdueFollowups = [...needFollowup, ...appointments].filter(
    (r) => r.due_at && new Date(r.due_at).getTime() <= now
  );

  return {
    missedCalls,
    needFollowup,
    appointments,
    completed,
    overdueFollowups,
    pendingTotal: missedCalls.length + needFollowup.length + appointments.length,
    urgentTotal: missedCalls.length + overdueFollowups.length,
  };
}

export async function completeReminder(reminderId) {
  if (!reminderId) return null;
  const nowIso = new Date().toISOString();
  const { data, error } = await supabase
    .from("reminders")
    .update({ status: "completed", completed_at: nowIso, updated_at: nowIso })
    .eq("id", reminderId)
    .select()
    .maybeSingle();

  if (error) {
    ctx.showToast(`Failed to complete reminder: ${error.message}`, "error");
    return null;
  }
  ctx.showToast("Reminder marked as completed.", "success");
  await checkPersistentReminders({ silentIfUnchanged: true });
  return data;
}

export async function dismissReminder(reminderId) {
  if (!reminderId) return null;
  const nowIso = new Date().toISOString();
  const { data, error } = await supabase
    .from("reminders")
    .update({ status: "dismissed", completed_at: nowIso, updated_at: nowIso })
    .eq("id", reminderId)
    .select()
    .maybeSingle();

  if (error) {
    ctx.showToast(`Failed to dismiss reminder: ${error.message}`, "error");
    return null;
  }
  ctx.showToast("Reminder dismissed.", "info");
  await checkPersistentReminders({ silentIfUnchanged: true });
  return data;
}

// =============================================================
// 3. Default Reminders Helper (ensureLeadReminder)
// =============================================================
export async function ensureLeadReminder(lead, options = {}) {
  if (!lead) return null;
  const rawStatus = (lead.lead_status || "").trim();
  const lowerStatus = rawStatus.toLowerCase();

  let reminderType = null;
  let dueAt = null;

  if (lowerStatus === "appointment booked" || lowerStatus.includes("appointment")) {
    reminderType = "appointment";
    dueAt = lead.consultation_date || lead.next_followup_at || null;
  } else if (
    lowerStatus === "need followup" ||
    lowerStatus === "follow-up" ||
    lowerStatus === "followup" ||
    lowerStatus.includes("follow")
  ) {
    reminderType = "followup";
    dueAt = lead.next_followup_at || lead.next_review_date || null;
  }

  // If lead moved to a closed/converted/completed status, optionally resolve pending followup reminders
  const isClosedStatus = [
    "converted",
    "completed",
    "closed",
    "not interested",
    "invalid",
    "lost",
  ].some((s) => lowerStatus === s);

  if (!reminderType) {
    if (isClosedStatus && lead.id) {
      const nowIso = new Date().toISOString();
      await supabase
        .from("reminders")
        .update({ status: "completed", completed_at: nowIso, updated_at: nowIso })
        .eq("lead_id", lead.id)
        .eq("status", "pending")
        .in("reminder_type", ["followup", "appointment"]);
      await checkPersistentReminders({ silentIfUnchanged: true });
    }
    return null;
  }

  // Default due_at to tomorrow 10:00 AM if not set
  if (!dueAt) {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(10, 0, 0, 0);
    dueAt = tomorrow.toISOString();
  } else {
    dueAt = new Date(dueAt).toISOString();
  }

  const hospCode = lead.hospital_code || getEffectiveHospitalCode();
  const hospMeta = getHospitalMeta(hospCode === "ALL" ? "SSM" : hospCode);
  const hospId = lead.hospital_id || hospMeta.id;
  const phone = normalizePhone10(lead.primary_phone || lead.normalized_phone || "");
  const patientName = lead.patient_name || "Patient";
  const nowIso = new Date().toISOString();
  const defaultNotes =
    options.notes ||
    (reminderType === "appointment"
      ? `Appointment booked (${rawStatus}) — confirm visit with patient.`
      : `Follow-up required (${rawStatus}).`);

  try {
    // Check if a pending reminder of same type already exists for this lead
    let existing = null;
    if (lead.id) {
      const { data } = await supabase
        .from("reminders")
        .select("id")
        .eq("lead_id", lead.id)
        .eq("reminder_type", reminderType)
        .eq("status", "pending")
        .maybeSingle();
      existing = data;
    }

    if (existing?.id) {
      const { data: updated, error } = await supabase
        .from("reminders")
        .update({
          due_at: dueAt,
          patient_name: patientName,
          phone_number: phone || null,
          notes: defaultNotes,
          updated_at: nowIso,
        })
        .eq("id", existing.id)
        .select()
        .maybeSingle();
      if (error) throw error;
      await checkPersistentReminders({ silentIfUnchanged: true });
      return updated;
    }

    const { data: inserted, error } = await supabase
      .from("reminders")
      .insert({
        hospital_id: hospId,
        hospital_code: hospMeta.code,
        lead_id: lead.id || null,
        phone_number: phone || "Unknown",
        patient_name: patientName,
        reminder_type: reminderType,
        status: "pending",
        due_at: dueAt,
        notes: defaultNotes,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .select()
      .maybeSingle();

    if (error) throw error;
    await checkPersistentReminders({ silentIfUnchanged: true });
    return inserted;
  } catch (err) {
    console.warn("ensureLeadReminder failed:", err);
    return null;
  }
}

// =============================================================
// 1. Complete Reminders View (renderRemindersView)
// =============================================================
export async function renderRemindersView(targetContainer = null) {
  injectStylesOnce();
  const container =
    typeof targetContainer === "string"
      ? document.querySelector(targetContainer)
      : targetContainer ||
        document.getElementById("remindersView") ||
        document.getElementById("remindersContainer");

  if (!container) return;

  const user = ctx.getCurrentUser();
  const isAdmin = isSuperAdminUser(user);

  const reminders = await fetchReminders({
    hospitalCode: isAdmin ? activeAdminHospFilter : getEffectiveHospitalCode(),
  });
  const buckets = computeReminderBuckets(reminders);

  const tabItemsMap = {
    missed_call: buckets.missedCalls,
    followup: buckets.needFollowup,
    appointment: buckets.appointments,
    completed: buckets.completed,
  };

  const q = activeSearchQuery.trim().toLowerCase();
  const currentList = (tabItemsMap[activeRemindersTab] || []).filter((item) => {
    if (!q) return true;
    return (
      (item.patient_name || "").toLowerCase().includes(q) ||
      (item.phone_number || "").toLowerCase().includes(q) ||
      (item.notes || "").toLowerCase().includes(q) ||
      (item.hospital_code || "").toLowerCase().includes(q)
    );
  });

  const adminFilterHtml = isAdmin
    ? `
      <select id="remindersHospFilter" class="rem-select" aria-label="Filter by hospital">
        <option value="ALL" ${activeAdminHospFilter === "ALL" ? "selected" : ""}>All 4 Hospitals</option>
        <option value="SSM" ${activeAdminHospFilter === "SSM" ? "selected" : ""}>SSM Hospital (Bangalore)</option>
        <option value="SHH" ${activeAdminHospFilter === "SHH" ? "selected" : ""}>Santasa Hassan (Hassan)</option>
        <option value="SMH" ${activeAdminHospFilter === "SMH" ? "selected" : ""}>Santasa Mysore (Mysore)</option>
        <option value="EDC" ${activeAdminHospFilter === "EDC" ? "selected" : ""}>Expert Diagnostic (Bangalore)</option>
      </select>
    `
    : `<span class="rem-hosp-pill">${escapeHtml(getHospitalMeta(getEffectiveHospitalCode()).location)}</span>`;

  container.innerHTML = `
    <div class="rem-shell">
      <div class="rem-header">
        <div>
          <h2 class="rem-title">Reminders & Follow-up Queue</h2>
          <p class="rem-subtitle">Missed calls stay pinned until callback &amp; lead update are completed.</p>
        </div>
        <div class="rem-controls">
          ${adminFilterHtml}
          <input
            type="search"
            id="remindersSearchInput"
            class="rem-search"
            placeholder="Search name, phone, notes..."
            value="${escapeHtml(activeSearchQuery)}"
          />
          <button type="button" id="remindersRefreshBtn" class="rem-btn rem-btn-secondary">↻ Refresh</button>
        </div>
      </div>

      <div class="rem-tabs" role="tablist">
        <button type="button" role="tab" class="rem-tab ${activeRemindersTab === "missed_call" ? "active" : ""}" data-rem-tab="missed_call">
          <span>🚨 Missed Calls</span>
          <span class="rem-tab-count ${buckets.missedCalls.length > 0 ? "urgent" : ""}">${buckets.missedCalls.length}</span>
        </button>
        <button type="button" role="tab" class="rem-tab ${activeRemindersTab === "followup" ? "active" : ""}" data-rem-tab="followup">
          <span>📞 Need Followup</span>
          <span class="rem-tab-count">${buckets.needFollowup.length}</span>
        </button>
        <button type="button" role="tab" class="rem-tab ${activeRemindersTab === "appointment" ? "active" : ""}" data-rem-tab="appointment">
          <span>📅 Appointments</span>
          <span class="rem-tab-count">${buckets.appointments.length}</span>
        </button>
        <button type="button" role="tab" class="rem-tab ${activeRemindersTab === "completed" ? "active" : ""}" data-rem-tab="completed">
          <span>✅ Completed</span>
          <span class="rem-tab-count">${buckets.completed.length}</span>
        </button>
      </div>

      <div class="rem-list">
        ${
          currentList.length === 0
            ? `<div class="rem-empty">
                <div class="rem-empty-icon">${activeRemindersTab === "missed_call" ? "🎉" : "📭"}</div>
                <div class="rem-empty-title">No reminders in this tab</div>
                <div class="rem-empty-sub">${
                  activeRemindersTab === "missed_call"
                    ? "All missed calls have been called back and resolved."
                    : "Items will appear here automatically from calls and lead updates."
                }</div>
              </div>`
            : currentList.map((r) => renderReminderCard(r)).join("")
        }
      </div>
    </div>
  `;

  bindRemindersViewEvents(container);
  updateNavBadge(buckets);
}

function renderReminderCard(r) {
  const hospMeta = getHospitalMeta(r.hospital_code);
  const phone10 = normalizePhone10(r.phone_number);
  const isCompleted = r.status === "completed" || r.status === "dismissed";
  const isOverdue = !isCompleted && r.due_at && new Date(r.due_at).getTime() < Date.now();
  const typeLabel =
    r.reminder_type === "missed_call"
      ? "Missed Call"
      : r.reminder_type === "appointment"
      ? "Appointment"
      : "Need Followup";

  const typeClass =
    r.reminder_type === "missed_call"
      ? "badge-missed"
      : r.reminder_type === "appointment"
      ? "badge-appt"
      : "badge-followup";

  return `
    <div class="rem-card ${isOverdue ? "is-overdue" : ""} ${isCompleted ? "is-completed" : ""}" data-reminder-id="${escapeHtml(r.id)}">
      <div class="rem-card-main">
        <div class="rem-card-top">
          <span class="rem-badge ${typeClass}">${escapeHtml(typeLabel)}</span>
          <span class="rem-badge badge-hosp">${escapeHtml(hospMeta.code)}</span>
          ${isOverdue ? `<span class="rem-badge badge-overdue">Overdue</span>` : ""}
          ${isCompleted ? `<span class="rem-badge badge-done">${escapeHtml(r.status)}</span>` : ""}
          <span class="rem-time">
            ${isCompleted ? `Completed: ${escapeHtml(formatDateTimeDisplay(r.completed_at || r.updated_at))}` : `Follow-up On: <strong>${escapeHtml(formatDateTimeDisplay(r.due_at || r.created_at))}</strong>`}
          </span>
        </div>
        <div class="rem-patient-row">
          <strong class="rem-patient-name">${escapeHtml(r.patient_name || "Patient")}</strong>
          <span class="rem-phone">${escapeHtml(phone10 ? `+91 ${phone10}` : r.phone_number || "No phone")}</span>
          <span class="rem-hosp-name">• ${escapeHtml(hospMeta.location)}</span>
        </div>
        ${r.notes ? `<div class="rem-notes">${escapeHtml(r.notes)}</div>` : ""}
        ${
          !isCompleted
            ? `<div style="margin-top:6px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                 <label style="font-size:11px;font-weight:700;color:#0f766e;">📅 Follow-up Date &amp; Time:</label>
                 <input type="datetime-local" class="rem-due-input" data-rem-due-id="${escapeHtml(r.id)}" data-lead-id="${escapeHtml(r.lead_id || "")}" value="${escapeHtml(r.due_at && !Number.isNaN(new Date(r.due_at).getTime()) ? new Date(new Date(r.due_at).getTime() - new Date(r.due_at).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : "")}" style="font-size:12px;padding:3px 8px;border:1px solid #cbd5e1;border-radius:6px;background:#f8fafc;color:#0f172a;" />
               </div>`
            : ""
        }
      </div>
      <div class="rem-card-actions">
        ${
          phone10
            ? `<button type="button" class="rem-btn rem-btn-call" data-rem-action="dial" data-phone="${escapeHtml(phone10)}">📞 Dial</button>
               <button type="button" class="rem-btn rem-btn-wa" data-rem-action="whatsapp" data-id="${escapeHtml(r.id)}" data-phone="${escapeHtml(phone10)}" data-name="${escapeHtml(r.patient_name || "Patient")}" data-hosp="${escapeHtml(hospMeta.code)}" data-type="${escapeHtml(r.reminder_type)}" data-lead-id="${escapeHtml(r.lead_id || "")}" data-due="${escapeHtml(r.due_at || "")}">💬 WhatsApp</button>`
            : ""
        }
        ${
          r.lead_id
            ? `<button type="button" class="rem-btn rem-btn-lead" data-rem-action="openLead" data-lead-id="${escapeHtml(r.lead_id)}">👤 Open Lead</button>`
            : ""
        }
        ${
          !isCompleted
            ? `<button type="button" class="rem-btn rem-btn-done" data-rem-action="complete" data-id="${escapeHtml(r.id)}">✔ Mark Done</button>`
            : ""
        }
      </div>
    </div>
  `;
}

function bindRemindersViewEvents(container) {
  container.querySelectorAll("[data-rem-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeRemindersTab = btn.getAttribute("data-rem-tab");
      renderRemindersView(container);
    });
  });

  const hospSelect = container.querySelector("#remindersHospFilter");
  if (hospSelect) {
    hospSelect.addEventListener("change", (e) => {
      activeAdminHospFilter = e.target.value;
      renderRemindersView(container);
    });
  }

  const searchInput = container.querySelector("#remindersSearchInput");
  if (searchInput) {
    searchInput.addEventListener("input", (e) => {
      activeSearchQuery = e.target.value;
      renderRemindersView(container);
    });
  }

  const refreshBtn = container.querySelector("#remindersRefreshBtn");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => renderRemindersView(container));
  }

  container.querySelectorAll(".rem-due-input").forEach((inp) => {
    const syncCardDueUi = () => {
      const remId = inp.getAttribute("data-rem-due-id");
      const leadId = inp.getAttribute("data-lead-id");
      if (!remId || !inp.value) return null;
      const iso = new Date(inp.value).toISOString();
      const card = inp.closest(".rem-card");
      const waBtn = card?.querySelector('[data-rem-action="whatsapp"]');
      if (waBtn) waBtn.setAttribute("data-due", iso);
      const timeEl = card?.querySelector(".rem-time");
      if (timeEl) timeEl.innerHTML = `Follow-up On: <strong>${escapeHtml(formatDateTimeDisplay(iso))}</strong>`;
      return { remId, leadId, iso };
    };
    inp.addEventListener("input", syncCardDueUi);
    inp.addEventListener("change", async () => {
      const info = syncCardDueUi();
      if (!info) return;
      await supabase.from("reminders").update({ due_at: info.iso, updated_at: new Date().toISOString() }).eq("id", info.remId);
      if (info.leadId) {
        await supabase.from("leads").update({ next_followup_at: info.iso, updated_at: new Date().toISOString() }).eq("id", info.leadId);
      }
      if (typeof ctx.showToast === "function") ctx.showToast("Follow-up date updated for WhatsApp & alerts.", "success");
    });
  });

  container.querySelectorAll("[data-rem-action]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const action = btn.getAttribute("data-rem-action");
      if (action === "dial") {
        ctx.dialNumber(btn.getAttribute("data-phone"));
      } else if (action === "whatsapp") {
        const liveDueVal = btn.closest(".rem-card")?.querySelector(".rem-due-input")?.value;
        const resolvedDue = liveDueVal ? new Date(liveDueVal).toISOString() : (btn.getAttribute("data-due") || null);
        openWhatsAppModal({
          phone: btn.getAttribute("data-phone"),
          patientName: btn.getAttribute("data-name"),
          hospitalCode: btn.getAttribute("data-hosp"),
          leadId: btn.getAttribute("data-lead-id") || null,
          reminderType: btn.getAttribute("data-type") || "followup",
          dueAt: resolvedDue,
        });
      } else if (action === "openLead") {
        const leadId = btn.getAttribute("data-lead-id");
        if (leadId) ctx.openLead(leadId);
      } else if (action === "complete") {
        const id = btn.getAttribute("data-id");
        await completeReminder(id);
        await renderRemindersView(container);
      }
    });
  });
}

// =============================================================
// 2. Persistent Missed-Call & Overdue Reminder Alerts
// =============================================================
export function startPersistentReminderAlerts(options = {}) {
  if (Object.keys(options).length > 0) {
    initReminders(options);
  }
  if (alertIntervalId) clearInterval(alertIntervalId);
  checkPersistentReminders({ silentIfUnchanged: false });
  alertIntervalId = setInterval(() => {
    checkPersistentReminders({ silentIfUnchanged: false });
  }, 60 * 1000);
}

export function stopPersistentReminderAlerts() {
  if (alertIntervalId) {
    clearInterval(alertIntervalId);
    alertIntervalId = null;
  }
}

export async function requestReminderNotificationPermission() {
  if (!("Notification" in window)) return false;
  if (Notification.permission === "granted") return true;
  if (Notification.permission === "denied") return false;
  try {
    const res = await Notification.requestPermission();
    return res === "granted";
  } catch {
    return false;
  }
}

export async function checkPersistentReminders({ silentIfUnchanged = false } = {}) {
  const user = ctx.getCurrentUser();
  if (!user) return null;

  const reminders = await fetchReminders({
    hospitalCode: isSuperAdminUser(user) ? "ALL" : getEffectiveHospitalCode(),
  });
  const buckets = computeReminderBuckets(reminders);
  updateNavBadge(buckets);
  renderPersistentAlertBanner(buckets);

  if (!silentIfUnchanged && Date.now() > snoozedUntil) {
    const now = Date.now();
    const reAlertMs = 3 * 60 * 1000; // Re-notify unresolved missed calls every 3 minutes

    for (const mc of buckets.missedCalls) {
      const last = lastBrowserAlertAt.get(mc.id) || 0;
      if (now - last >= reAlertMs) {
        lastBrowserAlertAt.set(mc.id, now);
        fireBrowserReminderNotification(mc, "🚨 Unresolved Missed Call");
        playGentleChime();
        break; // One browser notification per tick to avoid flooding
      }
    }

    if (buckets.missedCalls.length === 0 && buckets.overdueFollowups.length > 0) {
      const fu = buckets.overdueFollowups[0];
      const last = lastBrowserAlertAt.get(fu.id) || 0;
      if (now - last >= 5 * 60 * 1000) {
        lastBrowserAlertAt.set(fu.id, now);
        fireBrowserReminderNotification(fu, "⏰ Overdue Follow-up Reminder");
      }
    }
  }

  return buckets;
}

function fireBrowserReminderNotification(reminder, titlePrefix) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const hosp = getHospitalMeta(reminder.hospital_code);
  const phone10 = normalizePhone10(reminder.phone_number);
  try {
    const n = new Notification(`${titlePrefix} — ${hosp.code}`, {
      body: `${reminder.patient_name || "Patient"} (${phone10 ? `+91 ${phone10}` : reminder.phone_number || "No phone"}): ${reminder.notes || "Callback & lead update pending."}`,
      requireInteraction: reminder.reminder_type === "missed_call",
      tag: `santasa-rem-${reminder.id}`,
    });
    n.onclick = (e) => {
      e.preventDefault();
      window.focus();
      if (reminder.lead_id) {
        ctx.openLead(reminder.lead_id);
      } else {
        ctx.switchTab("reminders");
      }
      n.close();
    };
  } catch (err) {
    console.warn("Browser notification error:", err);
  }
}

function updateNavBadge(buckets) {
  const badge = document.getElementById("remindersNavBadge");
  if (badge) {
    const count = buckets.pendingTotal;
    badge.textContent = count > 99 ? "99+" : String(count);
    badge.classList.toggle("hidden", count === 0);
    badge.classList.toggle("is-urgent", buckets.missedCalls.length > 0);
  }
  if (typeof ctx.onCountChange === "function") {
    ctx.onCountChange(buckets);
  }
}

function renderPersistentAlertBanner(buckets) {
  const host =
    document.getElementById("remindersAlertBannerHost") ||
    document.querySelector(".main-content") ||
    document.body;
  if (!host) return;

  let banner = document.getElementById("persistentMissedCallBanner");
  const missedCount = buckets.missedCalls.length;
  const overdueCount = buckets.overdueFollowups.length;

  if (missedCount === 0 && overdueCount === 0) {
    if (banner) banner.remove();
    return;
  }

  if (Date.now() < snoozedUntil && missedCount === 0) {
    if (banner) banner.remove();
    return;
  }

  if (!banner) {
    banner = document.createElement("div");
    banner.id = "persistentMissedCallBanner";
    banner.className = "rem-persistent-banner";
    host.prepend(banner);
  }

  const topItem = buckets.missedCalls[0] || buckets.overdueFollowups[0];
  const hosp = getHospitalMeta(topItem.hospital_code);
  const phone10 = normalizePhone10(topItem.phone_number);
  const summaryText =
    missedCount > 0
      ? `<strong>${missedCount} Unresolved Missed Call${missedCount > 1 ? "s" : ""}</strong>${overdueCount > 0 ? ` &amp; ${overdueCount} overdue follow-up${overdueCount > 1 ? "s" : ""}` : ""} — Complete callback &amp; update lead to clear.`
      : `<strong>${overdueCount} Overdue Follow-up${overdueCount > 1 ? "s" : ""}</strong> needing attention.`;

  banner.innerHTML = `
    <div class="rem-banner-left">
      <span class="rem-banner-pulse">🚨</span>
      <div>
        <div class="rem-banner-title">${summaryText}</div>
        <div class="rem-banner-detail">
          Latest: <strong>${escapeHtml(topItem.patient_name || "Patient")}</strong>
          (${escapeHtml(phone10 ? `+91 ${phone10}` : topItem.phone_number || "No phone")}) • ${escapeHtml(hosp.location)}
        </div>
      </div>
    </div>
    <div class="rem-banner-actions">
      ${
        phone10
          ? `<button type="button" class="rem-btn rem-btn-call" data-banner-act="dial">📞 Dial</button>
             <button type="button" class="rem-btn rem-btn-wa" data-banner-act="wa">💬 WhatsApp</button>`
          : ""
      }
      ${
        topItem.lead_id
          ? `<button type="button" class="rem-btn rem-btn-lead" data-banner-act="lead">👤 Update Lead</button>`
          : ""
      }
      <button type="button" class="rem-btn rem-btn-secondary" data-banner-act="view">View All (${buckets.pendingTotal})</button>
    </div>
  `;

  banner.querySelector('[data-banner-act="dial"]')?.addEventListener("click", () => {
    ctx.dialNumber(phone10);
  });
  banner.querySelector('[data-banner-act="wa"]')?.addEventListener("click", () => {
    openWhatsAppModal({
      phone: phone10,
      patientName: topItem.patient_name || "Patient",
      hospitalCode: hosp.code,
      leadId: topItem.lead_id || null,
      reminderType: topItem.reminder_type,
      dueAt: topItem.due_at,
    });
  });
  banner.querySelector('[data-banner-act="lead"]')?.addEventListener("click", () => {
    if (topItem.lead_id) ctx.openLead(topItem.lead_id);
  });
  banner.querySelector('[data-banner-act="view"]')?.addEventListener("click", () => {
    activeRemindersTab = missedCount > 0 ? "missed_call" : "followup";
    ctx.switchTab("reminders");
  });
}

// =============================================================
// 4. Dial + Personal WhatsApp Composer Modal (openWhatsAppModal)
// =============================================================
export function buildPersonalWhatsAppMessage({
  patientName = "Patient",
  hospitalCode = "SSM",
  templateType = "appointment",
  dateStr = "",
  timeStr = "",
} = {}) {
  const hosp = getHospitalMeta(hospitalCode);
  const name = (patientName || "Patient").trim() || "Patient";
  const whenText = formatPickerDateTime(dateStr, timeStr);

  const fullAddr = hosp.address || hosp.location;
  const hoursLine = hosp.hours ? `\n🕒 Hours: ${hosp.hours}` : "";
  const webLine = hosp.website ? `\n🌐 Website: ${hosp.website}` : "";

  switch (templateType) {
    case "missed_call":
      return `Dear ${name},\n\nWarm greetings from *${hosp.name}*! We noticed we missed your call earlier and wanted to personally reach out to assist you.\n\nWe have noted a callback/consultation slot for *${whenText}*.\n\n📍 Address: ${fullAddr}\n📞 Phone: ${hosp.helpline}${hoursLine}\n\nPlease reply here or call us if another time works better for you.\n\nWarm regards,\n*${hosp.name}*`;
    case "followup":
      return `Dear ${name},\n\nThank you for speaking with us at *${hosp.name}*.\n\nAs discussed, I am following up regarding your care plan and have scheduled our next check-in for *${whenText}*.\n\n📍 Address: ${fullAddr}\n📞 Phone: ${hosp.helpline}${hoursLine}\n\nFeel free to message us anytime if you have questions before then.\n\nWarm regards,\n*${hosp.name} Patient Care*`;
    case "diagnostic":
      return `Dear ${name},\n\nGreetings from *${hosp.name}*!\n\nYour diagnostic / scan appointment is scheduled for *${whenText}*.\n\nPlease carry any previous reports and arrive 10–15 minutes early.\n📍 Address: ${fullAddr}\n📞 Phone: ${hosp.helpline}${hoursLine}${webLine}\n\nWe look forward to caring for you!`;
    case "appointment":
    default:
      return `Dear ${name},\n\nWarm greetings from *${hosp.name}*!\n\nThis is a personal confirmation for your upcoming appointment on *${whenText}*.\n\n📍 Address: ${fullAddr}\n📞 Phone: ${hosp.helpline}${hoursLine}${webLine}\n\nPlease arrive 15 minutes prior with any previous medical records. Reply to this message if you need any assistance!`;
  }
}

function ensureWhatsAppModalElement() {
  let modal = document.getElementById("whatsappComposerModal");
  if (modal) return modal;

  modal = document.createElement("div");
  modal.id = "whatsappComposerModal";
  modal.className = "modal-overlay hidden";
  modal.innerHTML = `
    <div class="modal-card rem-wa-modal-card">
      <div class="modal-header-teal">
        <h3>💬 Dial &amp; Personal WhatsApp Composer</h3>
        <button type="button" class="modal-close" id="waComposerCloseBtn" aria-label="Close">✕</button>
      </div>
      <div class="modal-body rem-wa-body">
        <div class="rem-wa-grid">
          <div class="rem-wa-field">
            <label for="waCompPatientName">Patient Name</label>
            <input type="text" id="waCompPatientName" class="rem-input" />
          </div>
          <div class="rem-wa-field">
            <label for="waCompPhone">Mobile Number (10 digits)</label>
            <div class="rem-wa-phone-row">
              <input type="text" id="waCompPhone" class="rem-input" placeholder="10-digit mobile" />
              <button type="button" id="waCompDialBtn" class="rem-btn rem-btn-call">📞 Dial</button>
            </div>
          </div>
          <div class="rem-wa-field">
            <label for="waCompHospital">Hospital &amp; City</label>
            <select id="waCompHospital" class="rem-input">
              <option value="SSM">SSM Hospital, Bangalore</option>
              <option value="SHH">Santasa Hassan Hospital, Hassan</option>
              <option value="SMH">Santasa Mysore Hospital, Mysore</option>
              <option value="EDC">Expert Diagnostic Center, Bangalore</option>
            </select>
          </div>
          <div class="rem-wa-field">
            <label for="waCompTemplate">Message Type</label>
            <select id="waCompTemplate" class="rem-input">
              <option value="appointment">Appointment Confirmation</option>
              <option value="followup">Personal Follow-up</option>
              <option value="missed_call">Missed Call Callback</option>
              <option value="diagnostic">Diagnostic / Visit Reminder</option>
            </select>
          </div>
          <div class="rem-wa-field">
            <label for="waCompDate">Appointment / Follow-up Date</label>
            <input type="date" id="waCompDate" class="rem-input" />
          </div>
          <div class="rem-wa-field">
            <label for="waCompTime">Time</label>
            <input type="time" id="waCompTime" class="rem-input" />
          </div>
        </div>
        <div class="rem-wa-field">
          <label for="waCompMessage">Personal WhatsApp Message (live preview — editable)</label>
          <textarea id="waCompMessage" class="rem-textarea" rows="8"></textarea>
        </div>
      </div>
      <div class="modal-footer rem-wa-footer">
        <button type="button" class="rem-btn rem-btn-secondary" id="waComposerCancelBtn">Cancel</button>
        <button type="button" class="rem-btn rem-btn-wa-send" id="waCompSendBtn">💬 Send on WhatsApp</button>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  return modal;
}

export function openWhatsAppModal(input = {}) {
  injectStylesOnce();
  const modal = ensureWhatsAppModalElement();

  // Support both lead objects and explicit option objects
  const patientName = input.patientName || input.patient_name || "Patient";
  const rawPhone = input.phone || input.primary_phone || input.normalized_phone || input.phone_number || "";
  const phone10 = normalizePhone10(rawPhone);
  const hospCode = getHospitalMeta(input.hospitalCode || input.hospital_code || getEffectiveHospitalCode()).code;
  const leadId = input.leadId || input.lead_id || input.id || null;

  let templateType = input.templateType || input.reminderType || input.reminder_type || "appointment";
  if (templateType === "update") templateType = "followup";

  // Default Date + Time from dueAt / consultation_date / next_followup_at or tomorrow 10:30 AM
  const refDate = input.dueAt || input.consultation_date || input.next_followup_at;
  const dt = refDate ? new Date(refDate) : new Date(Date.now() + 24 * 60 * 60 * 1000);
  if (!refDate) dt.setHours(10, 30, 0, 0);
  const defaultDate = !Number.isNaN(dt.getTime())
    ? `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`
    : "";
  const defaultTime = !Number.isNaN(dt.getTime())
    ? `${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}`
    : "10:30";

  activeWaContext = { leadId };

  const nameEl = document.getElementById("waCompPatientName");
  const phoneEl = document.getElementById("waCompPhone");
  const hospEl = document.getElementById("waCompHospital");
  const tplEl = document.getElementById("waCompTemplate");
  const dateEl = document.getElementById("waCompDate");
  const timeEl = document.getElementById("waCompTime");
  const msgEl = document.getElementById("waCompMessage");

  if (nameEl) nameEl.value = patientName;
  if (phoneEl) phoneEl.value = phone10 || rawPhone;
  if (hospEl) hospEl.value = hospCode;
  if (tplEl) tplEl.value = ["appointment", "followup", "missed_call", "diagnostic"].includes(templateType) ? templateType : "appointment";
  if (dateEl) dateEl.value = defaultDate;
  if (timeEl) timeEl.value = defaultTime;

  const refreshLivePreview = () => {
    if (!msgEl) return;
    msgEl.value = buildPersonalWhatsAppMessage({
      patientName: nameEl?.value || "Patient",
      hospitalCode: hospEl?.value || hospCode,
      templateType: tplEl?.value || "appointment",
      dateStr: dateEl?.value || "",
      timeStr: timeEl?.value || "",
    });
  };

  refreshLivePreview();

  // Bind live-update listeners (overwrite .oninput/.onchange to avoid duplicates)
  [nameEl, dateEl, timeEl].forEach((el) => {
    if (el) el.oninput = refreshLivePreview;
  });
  [hospEl, tplEl].forEach((el) => {
    if (el) el.onchange = refreshLivePreview;
  });

  const closeModal = () => modal.classList.add("hidden");
  document.getElementById("waComposerCloseBtn").onclick = closeModal;
  document.getElementById("waComposerCancelBtn").onclick = closeModal;

  document.getElementById("waCompDialBtn").onclick = () => {
    const p10 = normalizePhone10(phoneEl?.value);
    if (!p10) {
      ctx.showToast("Enter a valid 10-digit phone number to dial.", "error");
      return;
    }
    ctx.dialNumber(p10);
  };

  document.getElementById("waCompSendBtn").onclick = () => {
    const p10 = normalizePhone10(phoneEl?.value);
    if (!p10 || p10.length !== 10) {
      ctx.showToast("Please enter a valid 10-digit mobile number.", "error");
      return;
    }
    const text = msgEl?.value || "";
    const url = `https://wa.me/91${p10}?text=${encodeURIComponent(text)}`;
    window.open(url, "_blank", "noopener,noreferrer");
    ctx.showToast(`Opening WhatsApp for ${nameEl?.value || "patient"}...`, "success");

    if (activeWaContext?.leadId) {
      supabase
        .from("lead_activities")
        .insert({
          lead_id: activeWaContext.leadId,
          activity_type: "whatsapp",
          content: `Personal WhatsApp sent to +91${p10}`,
        })
        .then(() => {})
        .catch(() => {});
    }
    closeModal();
  };

  modal.classList.remove("hidden");
}

// =============================================================
// Scoped Styles (Self-contained so UI always looks crisp)
// =============================================================
function injectStylesOnce() {
  if (document.getElementById("santasa-reminders-styles")) return;
  const style = document.createElement("style");
  style.id = "santasa-reminders-styles";
  style.textContent = `
    .rem-shell { padding: 1.25rem; display: flex; flex-direction: column; gap: 1rem; }
    .rem-header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 1rem; }
    .rem-title { margin: 0; font-size: 1.25rem; font-weight: 700; color: #0f172a; }
    .rem-subtitle { margin: 0.25rem 0 0; font-size: 0.85rem; color: #64748b; }
    .rem-controls { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
    .rem-select, .rem-search, .rem-input, .rem-textarea {
      border: 1px solid #cbd5e1; border-radius: 8px; padding: 0.5rem 0.75rem; font-size: 0.875rem; background: #fff; color: #0f172a;
    }
    .rem-search { min-width: 220px; }
    .rem-hosp-pill { background: #ecfeff; color: #0e7490; border: 1px solid #a5f3fc; padding: 0.35rem 0.75rem; border-radius: 999px; font-size: 0.8rem; font-weight: 600; }
    .rem-tabs { display: flex; flex-wrap: wrap; gap: 0.5rem; border-bottom: 1px solid #e2e8f0; padding-bottom: 0.5rem; }
    .rem-tab {
      display: inline-flex; align-items: center; gap: 0.5rem; padding: 0.5rem 0.9rem; border-radius: 8px;
      border: 1px solid #e2e8f0; background: #f8fafc; color: #334155; font-weight: 600; font-size: 0.875rem; cursor: pointer;
    }
    .rem-tab.active { background: #0d9488; color: #fff; border-color: #0d9488; }
    .rem-tab-count { background: rgba(15,23,42,0.08); padding: 0.1rem 0.45rem; border-radius: 999px; font-size: 0.75rem; }
    .rem-tab.active .rem-tab-count { background: rgba(255,255,255,0.22); color: #fff; }
    .rem-tab-count.urgent { background: #dc2626; color: #fff; }
    .rem-list { display: flex; flex-direction: column; gap: 0.75rem; }
    .rem-card {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 1rem;
      background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 0.9rem 1rem; box-shadow: 0 1px 2px rgba(0,0,0,0.04);
    }
    .rem-card.is-overdue { border-left: 4px solid #dc2626; background: #fffafa; }
    .rem-card.is-completed { opacity: 0.85; background: #f8fafc; }
    .rem-card-main { display: flex; flex-direction: column; gap: 0.35rem; flex: 1; min-width: 240px; }
    .rem-card-top { display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem; }
    .rem-badge { font-size: 0.72rem; font-weight: 700; padding: 0.15rem 0.5rem; border-radius: 999px; text-transform: uppercase; }
    .badge-missed { background: #fee2e2; color: #b91c1c; }
    .badge-followup { background: #fef3c7; color: #b45309; }
    .badge-appt { background: #dbeafe; color: #1d4ed8; }
    .badge-hosp { background: #f1f5f9; color: #334155; }
    .badge-overdue { background: #dc2626; color: #fff; }
    .badge-done { background: #dcfce7; color: #15803d; }
    .rem-time { font-size: 0.78rem; color: #64748b; margin-left: 0.25rem; }
    .rem-patient-row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; font-size: 0.95rem; }
    .rem-phone { color: #0f766e; font-weight: 600; font-size: 0.875rem; }
    .rem-hosp-name { color: #64748b; font-size: 0.82rem; }
    .rem-notes { font-size: 0.84rem; color: #475569; }
    .rem-card-actions { display: flex; flex-wrap: wrap; gap: 0.45rem; }
    .rem-btn {
      border: none; border-radius: 8px; padding: 0.45rem 0.75rem; font-size: 0.82rem; font-weight: 600; cursor: pointer;
      display: inline-flex; align-items: center; gap: 0.3rem;
    }
    .rem-btn-call { background: #0284c7; color: #fff; }
    .rem-btn-wa { background: #16a34a; color: #fff; }
    .rem-btn-wa-send { background: #16a34a; color: #fff; padding: 0.6rem 1.1rem; font-size: 0.9rem; }
    .rem-btn-lead { background: #0d9488; color: #fff; }
    .rem-btn-done { background: #e2e8f0; color: #0f172a; }
    .rem-btn-secondary { background: #f1f5f9; color: #334155; border: 1px solid #cbd5e1; }
    .rem-empty { text-align: center; padding: 2.5rem 1rem; background: #fff; border: 1px dashed #cbd5e1; border-radius: 12px; }
    .rem-empty-icon { font-size: 2rem; margin-bottom: 0.5rem; }
    .rem-empty-title { font-weight: 700; color: #0f172a; }
    .rem-empty-sub { font-size: 0.85rem; color: #64748b; margin-top: 0.25rem; }
    .rem-persistent-banner {
      display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.75rem;
      background: linear-gradient(90deg, #fef2f2, #fff7ed); border: 1px solid #fecaca; border-left: 5px solid #dc2626;
      border-radius: 10px; padding: 0.75rem 1rem; margin: 0.75rem 1rem 0; box-shadow: 0 2px 6px rgba(220,38,38,0.08);
    }
    .rem-banner-left { display: flex; align-items: center; gap: 0.75rem; }
    .rem-banner-pulse { font-size: 1.35rem; }
    .rem-banner-title { font-size: 0.9rem; color: #7f1d1d; }
    .rem-banner-detail { font-size: 0.82rem; color: #9a3412; margin-top: 0.15rem; }
    .rem-banner-actions { display: flex; flex-wrap: wrap; gap: 0.45rem; }
    .rem-wa-modal-card { max-width: 640px; width: 95%; }
    .rem-wa-body { padding: 1.25rem; display: flex; flex-direction: column; gap: 1rem; }
    .rem-wa-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 0.75rem; }
    .rem-wa-field { display: flex; flex-direction: column; gap: 0.3rem; }
    .rem-wa-field label { font-size: 0.78rem; font-weight: 600; color: #475569; }
    .rem-wa-phone-row { display: flex; gap: 0.4rem; }
    .rem-wa-phone-row .rem-input { flex: 1; }
    .rem-textarea { width: 100%; resize: vertical; font-family: inherit; line-height: 1.45; }
    .rem-wa-footer { display: flex; justify-content: flex-end; gap: 0.6rem; padding: 0.9rem 1.25rem; border-top: 1px solid #e2e8f0; }
  `;
  document.head.appendChild(style);
}

// =============================================================
// Global Window Mount (for inline/legacy callers & admin_reports.js)
// =============================================================
export const SantasaReminders = {
  HOSPITAL_INFO,
  initReminders,
  subscribeRemindersRealtime,
  fetchReminders,
  computeReminderBuckets,
  renderRemindersView,
  completeReminder,
  dismissReminder,
  ensureLeadReminder,
  startPersistentReminderAlerts,
  stopPersistentReminderAlerts,
  requestReminderNotificationPermission,
  checkPersistentReminders,
  openWhatsAppModal,
  buildPersonalWhatsAppMessage,
  getHospitalMeta,
  normalizePhone10,
};

if (typeof window !== "undefined") {
  window.SantasaReminders = SantasaReminders;
}

export default SantasaReminders;
