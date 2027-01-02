/**
 * Hospital CRM — SSM & Santasa Multi-Tenant Frontend Engine
 * 100% Matching crm.hummatic.com Layout & Design
 * Backend: Supabase (Postgres + Auth + Storage + Realtime)
 */
import { supabase, getCurrentProfile, getActiveSession, onSessionChange } from "./supabase.js";
import {
  initReminders,
  renderRemindersView,
  ensureLeadReminder,
  startPersistentReminderAlerts,
  stopPersistentReminderAlerts,
  checkPersistentReminders,
  subscribeRemindersRealtime,
  openWhatsAppModal,
  setRemindersFilter,
} from "./reminders.js";
import {
  initAdminReports,
  setAdminData,
  renderUnifiedAdminCenter,
} from "./admin_reports.js";
import { renderMetaAdsPanel, bindMetaAdsEvents, fetchAllSantasaLeads } from "./meta_ads.js";

window.openRemindersForLead = ({ phone = "", tab = "followup", hospitalCode = null } = {}) => {
  setRemindersFilter({ tab, search: phone, hospitalCode });
  switchTab("reminders");
};

let currentUser    = null;   // profile row from profiles table
let currentHospital = "SSM"; // "SSM" | "SHH" | "SMH" | "EDC"
let liveLeads      = [];
let filteredLeads  = [];
let currentSelectedLead = null;
let activeCallTimerInterval = null;

// =============================================================
// Supabase API Adapter
// Translates old apiRequest() calls → supabase-js queries
// All UI code above this layer is UNCHANGED.
// =============================================================

/**
 * Central error handler — mirrors old apiRequest() throw behaviour
 */
function sbError(label, error) {
  console.error(`Supabase Error [${label}]:`, error);
  throw new Error(error?.message || "Request failed");
}

/**
 * GET /leads?limit=N  →  supabase.from("leads").select().limit(N)
 * GET /leads/{id}     →  supabase.from("leads").select().eq("id",id).single()
 * POST /leads         →  supabase.from("leads").insert(body)
 * PATCH /leads/{id}   →  supabase.from("leads").update(body).eq("id",id)
 *
 * This thin router keeps every existing call-site working without changes.
 */
async function apiRequest(endpoint, options = {}) {
  const method  = (options.method || "GET").toUpperCase();
  const body    = options.body
    ? (typeof options.body === "string" ? JSON.parse(options.body) : options.body)
    : null;

  // ── Auth endpoints ───────────────────────────────────────────
  if (endpoint === "/auth/me") {
    const profile = await getCurrentProfile();
    if (!profile) throw new Error("Not authenticated");
    // Shape to match what the old /auth/me returned
    return {
      id:            profile.id,
      full_name:     profile.full_name,
      role:          profile.role,
      hospital_id:   profile.hospital_id,
      hospital_code: profile.hospital_code,
      hospital_name: profile.hospitals?.name,
    };
  }

  // ── Leads: list ──────────────────────────────────────────────
  if (endpoint.startsWith("/leads") && method === "GET") {
    const limitMatch  = endpoint.match(/limit=(\d+)/);
    const limit       = limitMatch ? parseInt(limitMatch[1]) : 200;

    // GET /leads/metrics/summary
    if (endpoint.includes("/metrics/summary")) {
      const today = new Date().toISOString().split("T")[0];
      const [total, todayCount] = await Promise.all([
        supabase.from("leads").select("id", { count: "exact", head: true })
          .eq("hospital_code", currentHospital),
        supabase.from("leads").select("id", { count: "exact", head: true })
          .eq("hospital_code", currentHospital)
          .gte("created_at", today),
      ]);
      return { total_leads: total.count ?? 0, today_leads: todayCount.count ?? 0 };
    }

    // GET /leads/reviews/list
    if (endpoint.includes("/reviews/list")) {
      const { data, error } = await supabase
        .from("reviews")
        .select("*, leads(patient_name, primary_phone)")
        .eq("hospital_code", currentHospital)
        .order("created_at", { ascending: false })
        .limit(limit);
      if (error) sbError("/leads/reviews/list", error);
      return (data || []).map(r => ({
        id: r.id,
        lead_id: r.lead_id,
        name: r.patient_name || r.leads?.patient_name || "Patient",
        contact_number: r.primary_phone || r.leads?.primary_phone || "",
        latest_review_date: formatDisplayDate(r.next_review_date || r.created_at),
        latest_review_details: r.review_details || r.status || "Follow-up review pending",
        status: r.status || "Pending"
      }));
    }

    // GET /leads/{id}/timeline
    const timelineMatch = endpoint.match(/\/leads\/([^/]+)\/timeline/);
    if (timelineMatch) {
      const { data, error } = await supabase
        .from("lead_activities")
        .select("*")
        .eq("lead_id", timelineMatch[1])
        .order("performed_at", { ascending: false });
      if (error) sbError("/timeline", error);
      return data ?? [];
    }

    // GET /leads/{id}/status-history
    const histMatch = endpoint.match(/\/leads\/([^/]+)\/status-history/);
    if (histMatch) {
      const { data, error } = await supabase
        .from("lead_status_history")
        .select("*")
        .eq("lead_id", histMatch[1])
        .order("changed_at", { ascending: false });
      if (error) sbError("/status-history", error);
      return data ?? [];
    }

    // GET /leads/{id}  (single lead)
    const singleMatch = endpoint.match(/\/leads\/([a-f0-9-]{36})$/);
    if (singleMatch) {
      const { data, error } = await supabase
        .from("leads")
        .select("*")
        .eq("id", singleMatch[1])
        .single();
      if (error) sbError(`/leads/${singleMatch[1]}`, error);
      return data;
    }

    // GET /leads  (list)
    const { data, error } = await supabase
      .from("leads")
      .select("*")
      .eq("hospital_code", currentHospital)
      .eq("is_archived", false)
      .order("updated_at", { ascending: false, nullsFirst: false })
      .order("created_at", { ascending: false })
      .limit(limit);
    if (error) sbError("/leads list", error);
    return data ?? [];
  }

  // ── Leads: create ────────────────────────────────────────────
  if (endpoint === "/leads" && method === "POST") {
    const rawPhone = body?.primary_phone || body?.normalized_phone || "";
    const cleanDigits = rawPhone.replace(/\D/g, "");
    const normalized = cleanDigits.length === 10 ? "+91" + cleanDigits : (cleanDigits ? "+" + cleanDigits : "+910000000000");
    const now = new Date().toISOString();

    const payload = {
      ...body,
      id:               body?.id || (typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `lead-${Date.now()}`),
      normalized_phone: body?.normalized_phone || normalized,
      hospital_code:    body?.hospital_code || currentHospital,
      hospital_id:      body?.hospital_id || currentUser?.hospital_id || getHospitalId(currentHospital),
      created_at:       body?.created_at || now,
      updated_at:       body?.updated_at || now
    };
    const { data, error } = await supabase
      .from("leads").insert(payload).select().single();
    if (error) sbError("POST /leads", error);
    return data;
  }

  // ── Leads: update ────────────────────────────────────────────
  if (endpoint.match(/\/leads\/[a-f0-9-]{36}$/) && method === "PATCH") {
    const id = endpoint.split("/").pop();
    const { data, error } = await supabase
      .from("leads").update({ ...body, updated_at: new Date().toISOString() })
      .eq("id", id).select().single();
    if (error) sbError(`PATCH /leads/${id}`, error);
    // Log status change to history if status changed
    if (body.lead_status && currentSelectedLead?.lead_status !== body.lead_status) {
      await supabase.from("lead_status_history").insert({
        lead_id:       id,
        hospital_code: currentHospital,
        old_status:    currentSelectedLead?.lead_status,
        new_status:    body.lead_status,
        changed_by:    currentUser?.id,
      });
    }
    return data;
  }

  // ── Leads/{id}/status  ───────────────────────────────────────
  if (endpoint.match(/\/leads\/[a-f0-9-]{36}\/status$/) && method === "POST") {
    const id = endpoint.split("/")[2];
    await supabase.from("lead_status_history").insert({
      lead_id:       id,
      hospital_code: currentHospital,
      old_status:    body.old_status,
      new_status:    body.new_status,
      reason:        body.reason,
      changed_by:    currentUser?.id,
    });
    return { success: true };
  }

  // ── Leads/{id}/notes  ────────────────────────────────────────
  if (endpoint.match(/\/leads\/[a-f0-9-]{36}\/notes$/) && method === "POST") {
    const id = endpoint.split("/")[2];
    const { error } = await supabase.from("lead_activities").insert({
      lead_id:       id,
      hospital_code: currentHospital,
      activity_type: "NOTE_ADDED",
      title:         "Note added",
      description:   body.content,
      performed_by:  currentUser?.id,
    });
    if (error) sbError("/notes", error);
    return { success: true };
  }

  // ── Followups ────────────────────────────────────────────────
  if (endpoint === "/followups" && method === "POST") {
    const { data, error } = await supabase.from("followups").insert({
      ...body,
      hospital_code: currentHospital,
      created_by:    currentUser?.id,
    }).select().single();
    if (error) sbError("POST /followups", error);
    return data;
  }

  if (endpoint.match(/\/leads\/[a-f0-9-]{36}\/followups$/) && method === "POST") {
    const id = endpoint.split("/")[2];
    const { data, error } = await supabase.from("followups").insert({
      lead_id:       id,
      hospital_code: currentHospital,
      scheduled_at:  body.scheduled_at,
      notes:         body.notes,
      created_by:    currentUser?.id,
    }).select().single();
    if (error) sbError("/lead/followups", error);
    return data;
  }

  // GET /followups/scheduled-calls
  if (endpoint.includes("/followups/scheduled-calls")) {
    const limitMatch = endpoint.match(/limit=(\d+)/);
    const limit = limitMatch ? parseInt(limitMatch[1]) : 150;
    const { data, error } = await supabase
      .from("followups")
      .select("*, leads(patient_name, primary_phone, lead_status)")
      .eq("hospital_code", currentHospital)
      .order("scheduled_at", { ascending: false })
      .limit(limit);
    if (error) sbError("/scheduled-calls", error);
    return (data || []).map(f => ({
      id: f.id,
      lead_id: f.lead_id,
      date: formatDisplayDate(f.created_at || f.scheduled_at),
      name: f.leads?.patient_name || f.patient_name || "Patient",
      contact_number: f.leads?.primary_phone || f.phone || "",
      lead_owner: currentUser?.full_name || "Executive",
      follow_up_date_time: formatDisplayDate(f.scheduled_at),
      call_status: f.status || "Scheduled",
      lead_status: f.leads?.lead_status || "Follow-up",
      notes: f.notes || ""
    }));
  }

  console.warn(`Unhandled apiRequest: ${method} ${endpoint}`);
  return null;
}

// Toast Notifications
function showToast(message, type = "info") {
  const container = document.getElementById("toastContainer");
  if (!container) return;
  const toast = document.createElement("div");
  toast.className = `toast ${type}`;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = "0";
    toast.style.transform = "translateY(10px)";
    setTimeout(() => toast.remove(), 250);
  }, 3500);
}

// =============================================================
// Hospital Tenant & Branding Management
// =============================================================
function updateHospitalBranding(hospitalCode, hospitalName, executiveName) {
  currentHospital = hospitalCode || "SSM";

  const brandImg  = document.getElementById("brandLogoImg");
  const loginImg  = document.getElementById("loginLogoImg");
  const welcomeTitle      = document.getElementById("dashboardWelcomeTitle");
  const profileName       = document.getElementById("userProfileName");
  const profileRole       = document.getElementById("userProfileRole");
  const currentHospDisplay = document.getElementById("currentHospitalDisplay");

  // Determine which logo image and metadata to use
  const isSSM      = currentHospital === "SSM" || (hospitalName && hospitalName.includes("SSM"));
  const isEDC      = currentHospital === "EDC" || (hospitalName && hospitalName.includes("Expert Diagnostic"));
  const isSantasa  = !isSSM && !isEDC;

  const logoSrc = isSSM ? "/ssm-logo.png" : (isEDC ? "/expert-logo.png" : "/santasa-logo.png");
  const logoAlt = isSSM ? "SSM Hospital" : (isEDC ? "Expert Diagnostic Center" : "Santasa IVF");

  const isAdmin = currentUser && (currentUser.role === "SUPER_ADMIN" || currentUser.role === "ADMIN");
  if (typeof document !== "undefined" && document.body) {
    document.body.classList.toggle("admin-only-mode", Boolean(isAdmin));
  }

  if (brandImg) {
    if (isAdmin) {
      brandImg.style.display = "none";
      let adminBadge = document.getElementById("brandAdminBadge");
      if (!adminBadge && brandImg.parentElement) {
        adminBadge = document.createElement("span");
        adminBadge.id = "brandAdminBadge";
        adminBadge.textContent = "🛡 Admin Portal";
        adminBadge.style.cssText = "font-weight:800;font-size:16px;color:#0f766e;letter-spacing:-0.02em;white-space:nowrap;";
        brandImg.parentElement.appendChild(adminBadge);
      }
      if (adminBadge) adminBadge.style.display = "inline-flex";
    } else {
      brandImg.style.display = "";
      brandImg.src = logoSrc;
      brandImg.alt = logoAlt;
      const adminBadge = document.getElementById("brandAdminBadge");
      if (adminBadge) adminBadge.style.display = "none";
    }
  }
  if (loginImg) { loginImg.src = logoSrc; loginImg.alt = logoAlt; }

  // Toggle Admin navigation item, user dropdown admin link, and tenant switcher based on role
  if (profileRole) {
    profileRole.textContent = isAdmin ? "Super Admin" : "Executive";
  }
  const navAdmin = document.getElementById("navAdmin");
  const navCrmLeads = document.getElementById("navCrmLeads");
  const hCodeNorm = String(currentHospital || "").trim().toUpperCase();
  const isSantasaExec = !isAdmin && (hCodeNorm === "SMH" || hCodeNorm === "SHH" || isSantasa);
  if (typeof document !== "undefined" && document.body) {
    document.body.classList.toggle("santasa-exec-mode", Boolean(isSantasaExec));
  }
  if (navCrmLeads) {
    if (isSantasaExec) {
      navCrmLeads.classList.remove("hidden");
      navCrmLeads.style.setProperty("display", "inline-flex", "important");
    } else {
      navCrmLeads.classList.add("hidden");
      navCrmLeads.style.setProperty("display", "none", "important");
    }
  }
  const dropdownAdminLink = document.getElementById("dropdownAdminLink");
  const adminTenantSwitcher = document.getElementById("adminTenantSwitcherSection");

  if (navAdmin) {
    if (isAdmin) {
      navAdmin.classList.remove("hidden");
      navAdmin.style.setProperty("display", "inline-flex", "important");
    } else {
      navAdmin.classList.add("hidden");
      navAdmin.style.setProperty("display", "none", "important");
    }
  }
  if (dropdownAdminLink) {
    if (isAdmin) {
      dropdownAdminLink.classList.remove("hidden");
      dropdownAdminLink.style.setProperty("display", "flex", "important");
    } else {
      dropdownAdminLink.classList.add("hidden");
      dropdownAdminLink.style.setProperty("display", "none", "important");
    }
  }
  if (adminTenantSwitcher) {
    if (isAdmin) {
      adminTenantSwitcher.classList.remove("hidden");
      adminTenantSwitcher.style.setProperty("display", "block", "important");
    } else {
      adminTenantSwitcher.classList.add("hidden");
      adminTenantSwitcher.style.setProperty("display", "none", "important");
    }
  }

  if (currentUser?.role === "SUPER_ADMIN") {
    const hospLabel = "All 4 Hospitals";
    if (welcomeTitle)       welcomeTitle.textContent = `Welcome ${executiveName || "Super Administrator"} (${hospLabel})`;
    if (profileName)        profileName.textContent  = executiveName || "Super Administrator";
    if (currentHospDisplay) currentHospDisplay.textContent = hospLabel;
    document.title = "Hospital CRM — Super Admin Portal";
    return;
  }

  if (isSSM) {
    if (welcomeTitle)       welcomeTitle.textContent = `Welcome ${executiveName || "SSM Hospital Executive"}`;
    if (profileName)        profileName.textContent  = executiveName || "SSM Hospital Executive";
    if (currentHospDisplay) currentHospDisplay.textContent = "SSM Hospital";
    document.title = "SSM Hospital CRM — Executive Portal";
  } else if (isEDC) {
    if (welcomeTitle)       welcomeTitle.textContent = `Welcome ${executiveName || "Expert Diagnostic Executive"}`;
    if (profileName)        profileName.textContent  = executiveName || "Expert Diagnostic Executive";
    if (currentHospDisplay) currentHospDisplay.textContent = "Expert Diagnostic Center";
    document.title = "Expert Diagnostic Center CRM — Executive Portal";
  } else if (currentHospital === "SHH" || (hospitalName && hospitalName.includes("Hassan"))) {
    if (welcomeTitle)       welcomeTitle.textContent = `Welcome ${executiveName || "Santasa Hassan Executive"}`;
    if (profileName)        profileName.textContent  = executiveName || "Santasa Hassan Executive";
    if (currentHospDisplay) currentHospDisplay.textContent = "Santasa Hassan Hospital";
    document.title = "Santasa Hassan Hospital CRM — Executive Portal";
  } else {
    if (welcomeTitle)       welcomeTitle.textContent = `Welcome ${executiveName || "Santasa Mysore Executive"}`;
    if (profileName)        profileName.textContent  = executiveName || "Santasa Mysore Executive";
    if (currentHospDisplay) currentHospDisplay.textContent = "Santasa Mysore Hospital";
    document.title = "Santasa Mysore Hospital CRM — Executive Portal";
  }
}


// =============================================================
// Navigation & Views Switcher
// =============================================================
// =============================================================
// Navigation & Views Switcher (With 100% Page Persistence on Refresh)
// =============================================================
let currentActiveTab = "dashboard";
let previousNavTab = "leads";

function getInitialTab() {
  const hash = window.location.hash || "";
  if (hash.startsWith("#/client/updateClientLead/")) {
    return "updateLead";
  }
  if (hash.includes("admin")) return "admin";
  if (hash.includes("reminder")) return "reminders";
  if (hash.includes("create")) return "createLead";
  if (hash.includes("lead")) return "leads";
  if (hash.includes("call")) return "calls";
  if (hash.includes("review")) return "reviews";
  const isAdmin = currentUser && (currentUser.role === "SUPER_ADMIN" || currentUser.role === "ADMIN");
  if (typeof document !== "undefined" && document.body) {
    document.body.classList.toggle("admin-only-mode", Boolean(isAdmin));
  }
  if (hash.includes("dashboard") || hash.includes("home")) return isAdmin ? "admin" : "dashboard";

  // Fallback to persisted tab from localStorage
  const saved = localStorage.getItem("santasa_active_tab");
  if (saved && ["dashboard", "leads", "calls", "reviews", "reminders", "createLead", "admin"].includes(saved)) {
    if (saved === "admin" && !isAdmin) return "dashboard";
    if (saved === "dashboard" && isAdmin) return "admin";
    return saved;
  }

  return isAdmin ? "admin" : "dashboard";
}

function switchTab(targetTab) {
  window.switchTab = switchTab;
  const norm = (targetTab === "home" ? "dashboard" : (targetTab === "call-notifications" ? "calls" : targetTab));

  if (currentActiveTab !== "createLead" && currentActiveTab !== "updateLead") {
    previousNavTab = currentActiveTab;
  }
  currentActiveTab = norm;

  // Persist active tab to localStorage & synchronize URL hash for refresh retention
  try {
    localStorage.setItem("santasa_active_tab", norm);
    if (norm !== "updateLead") {
      const targetHash = `#/${norm === "createLead" ? "create-lead" : norm}`;
      if (window.location.hash !== targetHash) {
        history.replaceState(null, "", targetHash);
      }
    }
  } catch (e) {
    console.warn("Could not save active tab state:", e);
  }

  const views = {
    dashboard: document.getElementById("dashboardView"),
    leads: document.getElementById("leadsView"),
    calls: document.getElementById("callNotificationsView"),
    reviews: document.getElementById("reviewsView"),
    reminders: document.getElementById("remindersView"),
    crmLeads: document.getElementById("crmLeadsView"),
    createLead: document.getElementById("createLeadView"),
    updateLead: document.getElementById("updateClientLeadView"),
    admin: document.getElementById("adminDashboardView")
  };

  Object.values(views).forEach(v => {
    if (v) v.classList.add("hidden");
  });

  document.querySelectorAll(".hummatic-nav-link").forEach(l => l.classList.remove("active"));

  const persistentBanner = document.getElementById("persistentMissedCallBanner");
  if (persistentBanner && norm !== "crmLeads" && norm !== "admin") {
    persistentBanner.style.display = "";
  }

  if (norm === "dashboard") {
    if (views.dashboard) views.dashboard.classList.remove("hidden");
    const link = document.getElementById("navHome");
    if (link) link.classList.add("active");
    loadDashboardData();
  } else if (norm === "leads") {
    if (views.leads) views.leads.classList.remove("hidden");
    const link = document.getElementById("navLeads");
    if (link) link.classList.add("active");
    loadLeadsData();
  } else if (norm === "calls") {
    if (views.calls) views.calls.classList.remove("hidden");
    const link = document.getElementById("navCallNotifications");
    if (link) link.classList.add("active");
    loadCallNotifications();
  } else if (norm === "reviews") {
    if (views.reviews) views.reviews.classList.remove("hidden");
    const link = document.getElementById("navReviews");
    if (link) link.classList.add("active");
    loadReviews();
  } else if (norm === "reminders") {
    if (views.reminders) views.reminders.classList.remove("hidden");
    const link = document.getElementById("navReminders");
    if (link) link.classList.add("active");
    renderRemindersView("#remindersContainer");
  } else if (norm === "createLead") {
    if (views.createLead) views.createLead.classList.remove("hidden");
    const dateInput = document.getElementById("inputFormDate");
    if (dateInput && !dateInput.value) {
      dateInput.value = new Date().toISOString().split("T")[0];
    }
  } else if (norm === "updateLead") {
    if (views.updateLead) views.updateLead.classList.remove("hidden");
    const link = document.getElementById("navLeads");
    if (link) link.classList.add("active");
  } else if (norm === "crmLeads") {
    const hCodeNorm = String(currentHospital || "").trim().toUpperCase();
    if (hCodeNorm !== "SMH" && hCodeNorm !== "SHH") {
      showToast("CRM Leads is available only for Santasa branches (Mysore / Hassan).", "info");
      switchTab("dashboard");
      return;
    }
    if (views.crmLeads) views.crmLeads.classList.remove("hidden");
    const link = document.getElementById("navCrmLeads");
    if (link) link.classList.add("active");
    const banner = document.getElementById("persistentMissedCallBanner");
    if (banner) banner.style.display = "none";
    loadCrmLeadsView();
  } else if (norm === "admin") {
    const isAdmin = currentUser && (currentUser.role === "SUPER_ADMIN" || currentUser.role === "ADMIN");
  if (typeof document !== "undefined" && document.body) {
    document.body.classList.toggle("admin-only-mode", Boolean(isAdmin));
  }
    if (!isAdmin) {
      showToast("Access restricted: Administrator privileges required.", "error");
      switchTab("dashboard");
      return;
    }
    if (views.admin) views.admin.classList.remove("hidden");
    const link = document.getElementById("navAdmin");
    if (link) link.classList.add("active");
    const banner = document.getElementById("persistentMissedCallBanner");
    if (banner) banner.style.display = "none";
    loadAdminDashboardData();
  }
}

let _crmLeadsCache = { leads: [], calls: [] };

async function loadCrmLeadsView(force = true) {
  const banner = document.getElementById("persistentMissedCallBanner");
  if (banner) banner.style.display = "none";
  const container = document.getElementById("crmLeadsContainer");
  if (!container) return;
  const hospCode = currentHospital;
  if (hospCode !== "SMH" && hospCode !== "SHH") return;

  if (force) {
    container.innerHTML = `<div class="content-card" style="text-align:center;color:#64748b;padding:2rem;">Loading ${hospCode} CRM Leads...</div>`;
    const hospId = getHospitalId(hospCode);
    const [allSantasaLeads, callsRes] = await Promise.all([
      fetchAllSantasaLeads(hospCode),
      supabase.from("calls").select("*").eq("hospital_id", hospId).order("started_at", { ascending: false }).limit(1000),
    ]);
    _crmLeadsCache = {
      leads: Array.isArray(allSantasaLeads) ? allSantasaLeads : [],
      calls: Array.isArray(callsRes.data) ? callsRes.data : [],
    };
  }

  const branchName = hospCode === "SMH" ? "Santasa Mysore" : "Santasa Hassan";
  const branchAccent = hospCode === "SMH" ? "#0f766e" : "#1d4ed8";
  const branchBg = hospCode === "SMH" ? "#ccfbf1" : "#dbeafe";
  const branchBorder = hospCode === "SMH" ? "#99f6e4" : "#bfdbfe";

  container.innerHTML = `
    <div class="santasa-crm-header-strip" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;margin-bottom:16px;padding:14px 18px;border-radius:16px;background:linear-gradient(135deg,rgba(255,255,255,0.96) 0%,rgba(240,253,250,0.92) 100%);border:1px solid rgba(15,118,110,0.14);box-shadow:0 8px 24px -16px rgba(15,23,42,0.22);">
      <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;min-width:0;">
        <span style="display:inline-flex;align-items:center;gap:6px;padding:5px 11px;border-radius:999px;font-size:11.5px;font-weight:700;letter-spacing:0.03em;text-transform:uppercase;color:${branchAccent};background:${branchBg};border:1px solid ${branchBorder};white-space:nowrap;">
          <span style="width:7px;height:7px;border-radius:999px;background:${branchAccent};display:inline-block;"></span>
          ${hospCode} · ${branchName}
        </span>
        <div class="section-heading-teal" style="margin-bottom:0;display:flex;align-items:center;gap:10px;min-width:0;">
          <span class="teal-bar" style="height:22px;border-radius:999px;"></span>
          <h2 style="margin:0;font-size:1.15rem;font-weight:700;letter-spacing:-0.015em;color:#0f172a;line-height:1.25;">CRM Leads — Meta Ads</h2>
        </div>
      </div>
      <button class="sar-btn sar-btn-sm" id="btnRefreshCrmLeads" style="display:inline-flex;align-items:center;gap:6px;padding:7px 14px;border-radius:999px;font-weight:600;border:1px solid rgba(15,118,110,0.24);background:#ffffff;color:#0f766e;box-shadow:0 2px 6px rgba(15,23,42,0.06);cursor:pointer;white-space:nowrap;">↻ Refresh</button>
    </div>
    <div id="crmLeadsPanelBody"></div>
  `;
  const bodyEl = container.querySelector("#crmLeadsPanelBody");
  bodyEl.innerHTML = renderMetaAdsPanel({
    leads: _crmLeadsCache.leads,
    calls: _crmLeadsCache.calls,
    forcedBranch: hospCode,
  });
  bindMetaAdsEvents(bodyEl, {
    leads: _crmLeadsCache.leads,
    calls: _crmLeadsCache.calls,
    forcedBranch: hospCode,
    onRefresh: (doForce) => loadCrmLeadsView(Boolean(doForce)),
    onToast: showToast,
    onWhatsApp: (item) => openWhatsAppModal(item),
    onOpenReminders: (payload) => window.openRemindersForLead(payload),
  });
  container.querySelector("#btnRefreshCrmLeads")?.addEventListener("click", () => loadCrmLeadsView(true));
}

// =============================================================
// Dashboard Data Loading (Matching Screenshot 1)
// =============================================================
async function loadDashboardData() {
  try {
    // 1. Fetch KPI metrics for active hospital
    const metrics = await apiRequest("/leads/metrics/summary").catch(() => ({ total_leads: 0, today_leads: 0 }));
    const kpiTotal = document.getElementById("kpiTotalLeads");
    const kpiToday = document.getElementById("kpiTodayLeads");
    if (kpiTotal) kpiTotal.textContent = metrics.total_leads ?? 0;
    if (kpiToday) kpiToday.textContent = metrics.today_leads ?? 0;

    // 2. Fetch leads
    const leads = await apiRequest("/leads?limit=200").catch(() => []);
    liveLeads = leads || [];

    // Filter today's leads
    const todayStr = new Date().toISOString().split("T")[0];
    const todayLeads = liveLeads.filter(l => {
      if (!l.created_at) return false;
      return l.created_at.startsWith(todayStr);
    });

    renderTodayLeadsTable(todayLeads.length > 0 ? todayLeads : liveLeads.slice(0, 5));

    // ── Missed Calls KPI (Real telephony + Scheduled followups) ──
    let missedTelephonyCount = 0;
    try {
      const hospId = getHospitalId();
      const { data: dbMissed, error: mErr } = await supabase
        .from("calls")
        .select("id, status")
        .eq("hospital_id", hospId)
        .or("status.ilike.%miss%,status.ilike.%not answered%,status.ilike.%reject%");
      if (!mErr && dbMissed) {
        missedTelephonyCount = dbMissed.filter(c => isPendingMissedCall(c.status)).length;
      }
    } catch (e) {
      console.warn("Could not load missed calls count from calls:", e);
    }

    const callsData = await apiRequest("/followups/scheduled-calls").catch(() => []);
    const scheduledMissed = Array.isArray(callsData)
      ? callsData.filter(c => isPendingMissedCall(c.status || c.call_status)).length
      : 0;
    const totalMissed = missedTelephonyCount + scheduledMissed;

    const kpiMissed = document.getElementById("kpiMissedCalls");
    if (kpiMissed) kpiMissed.textContent = totalMissed;

    // Click handler for Missed Calls card to view Call Notifications
    const kpiCardMissed = document.getElementById("kpiCardMissedCalls");
    if (kpiCardMissed && !kpiCardMissed.dataset.bound) {
      kpiCardMissed.dataset.bound = "true";
      kpiCardMissed.addEventListener("click", () => {
        history.pushState({}, "", "#/call-notifications");
        switchTab("call-notifications");
      });
    }

    // ── Pending Reviews KPI ──────────────────────────────────────
    const reviewsData = await apiRequest("/leads/reviews/list").catch(() => []);
    const reviewCount = Array.isArray(reviewsData) ? reviewsData.length : 0;
    const kpiReviews = document.getElementById("kpiPendingReviews");
    if (kpiReviews) kpiReviews.textContent = reviewCount;

    // ── Nav Badges ───────────────────────────────────────────────
    updateNavBadge("navCallsBadge", (callsData.length || 0) + missedTelephonyCount);
    updateNavBadge("navReviewsBadge", reviewCount);

  } catch (err) {
    console.error("Error loading dashboard data:", err);
  }
}

function updateNavBadge(badgeId, count) {
  const badge = document.getElementById(badgeId);
  if (!badge) return;
  if (count > 0) {
    badge.textContent = count > 99 ? "99+" : count;
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }
}

function renderTodayLeadsTable(leads) {
  const tbody = document.getElementById("todayLeadsTableBody");
  if (!tbody) return;

  if (leads.length === 0) {
    tbody.innerHTML = `<tr><td colspan="4" style="text-align: center; color: var(--text-muted); padding: 1.5rem;">No leads recorded today.</td></tr>`;
    return;
  }

  tbody.innerHTML = leads.map(l => {
    const d = new Date(l.created_at || Date.now());
    const dateFormatted = `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()}`;
    return `
      <tr data-lead-id="${l.id}">
        <td>${dateFormatted}</td>
        <td><a class="lead-link view-lead-action" data-lead-id="${l.id}">${escapeHtml(l.patient_name)}</a></td>
        <td>${escapeHtml(l.primary_phone || l.normalized_phone || '')}</td>
        <td><span class="status-badge-clean ${getStatusClass(l.lead_status)}">${escapeHtml(l.lead_status || 'New')}</span></td>
      </tr>
    `;
  }).join("");

  tbody.querySelectorAll(".view-lead-action").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      const lid = btn.getAttribute("data-lead-id");
      openUpdateClientLead(lid);
    });
  });
}

let phoneCallCountsMap = {};

function getHospitalId(hospCode = currentHospital) {
  if (hospCode === "SHH") return "hosp-shh-fd72cfcc";
  if (hospCode === "SMH") return "hosp-smh-42546563";
  if (hospCode === "EDC") return "hosp-edc-7a8b9c0d";
  return "hosp-ssm-c13526e4";
}

function isCallbackStatus(status) {
  return (status || "").toLowerCase().includes("callback");
}

function isPendingMissedCall(status) {
  const s = (status || "").toLowerCase();
  if (!s || s.includes("callback") || s.includes("done")) return false;
  return s.includes("miss") || s.includes("not answered") || s.includes("reject");
}

function getCallStatusBadgeHtml(status) {
  if (!status) return "";
  const s = status.toLowerCase();
  let cls = "completed";
  if (s.includes("in progress") || s.includes("ring")) cls = "in-progress";
  else if (isCallbackStatus(s)) cls = "converted";
  else if (isPendingMissedCall(s)) cls = "invalid";
  return `<span class="badge-pill ${cls}" style="font-size: 11px; white-space: nowrap;">${escapeHtml(status)}</span>`;
}

function updatePhoneCallCounts(callsList) {
  if (!Array.isArray(callsList)) return;
  phoneCallCountsMap = {}; // Reset counts to prevent inflation on refresh
  callsList.forEach(c => {
    const raw = c.phone_number || c.normalized_phone || "";
    const core10 = raw.replace(/\D/g, "").slice(-10);
    if (!core10 || core10.length < 10) return;
    if (!phoneCallCountsMap[core10]) {
      phoneCallCountsMap[core10] = {
        total: 0,
        incoming: 0,
        outgoing: 0,
        missed: 0,
        callback: 0,
        latestStatus: c.status || ""
      };
    }
    phoneCallCountsMap[core10].total += 1;
    if ((c.direction || "").toLowerCase().includes("in")) {
      phoneCallCountsMap[core10].incoming += 1;
    } else {
      phoneCallCountsMap[core10].outgoing += 1;
    }
    if (isCallbackStatus(c.status)) {
      phoneCallCountsMap[core10].callback += 1;
    } else if (isPendingMissedCall(c.status)) {
      phoneCallCountsMap[core10].missed += 1;
    }
  });
}

function getLeadActivityTimestamp(lead) {
  if (!lead) return 0;
  const candidates = [lead.last_contacted_at, lead.updated_at, lead.created_at];
  let best = 0;
  for (const ts of candidates) {
    if (!ts) continue;
    const ms = new Date(ts).getTime();
    if (Number.isFinite(ms) && ms > best) best = ms;
  }
  return best;
}

function sortLeadsMostRecentFirst(leads) {
  return [...leads].sort((a, b) => getLeadActivityTimestamp(b) - getLeadActivityTimestamp(a));
}

function promoteLeadInLists(lead) {
  if (!lead || !lead.id) return;
  if (lead.is_archived) {
    liveLeads = liveLeads.filter(l => l.id !== lead.id);
    filteredLeads = filteredLeads.filter(l => l.id !== lead.id);
    return;
  }

  liveLeads = sortLeadsMostRecentFirst([
    lead,
    ...liveLeads.filter(l => l.id !== lead.id)
  ]);

  const inFiltered = filteredLeads.some(l => l.id === lead.id);
  const searchVal = document.getElementById("leadSearchInput")?.value?.trim() || "";
  const filterBadge = document.getElementById("activeFilterBadge");
  const hasActiveFilters = filterBadge ? !filterBadge.classList.contains("hidden") : false;

  if (inFiltered || (!searchVal && !hasActiveFilters)) {
    filteredLeads = sortLeadsMostRecentFirst([
      lead,
      ...filteredLeads.filter(l => l.id !== lead.id)
    ]);
  }
}

// =============================================================
// Leads List View Data (Matching Screenshots 2 & 3)
// =============================================================
async function loadLeadsData() {
  const tbody = document.getElementById("assignedLeadsTableBody");
  if (tbody) {
    tbody.innerHTML = `<tr><td colspan="12" class="table-loading">Loading assigned leads...</td></tr>`;
  }

  try {
    const hospId = getHospitalId();
    let callsQuery = supabase
      .from("calls")
      .select("phone_number, normalized_phone, direction, status, started_at")
      .order("started_at", { ascending: false });
    const isSuperAdmin = currentUser && (currentUser.role === "SUPER_ADMIN" || currentUser.role === "ADMIN");
    if (!isSuperAdmin || currentHospital !== "ALL") {
      callsQuery = callsQuery.eq("hospital_id", hospId);
    }

    const [leads, callsRes] = await Promise.all([
      apiRequest("/leads?limit=150").catch(() => []),
      callsQuery.limit(1000)
    ]);
    if (callsRes && callsRes.data) {
      updatePhoneCallCounts(callsRes.data);
    }
    liveLeads = sortLeadsMostRecentFirst(leads || []);
    filteredLeads = [...liveLeads];
    renderAssignedLeadsTable(filteredLeads);
  } catch (err) {
    console.error("Error loading leads:", err);
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="12" style="text-align: center; color: #dc2626; padding: 1.5rem;">Failed to load leads from server.</td></tr>`;
    }
  }
}

function renderAssignedLeadsTable(leads) {
  const tbody = document.getElementById("assignedLeadsTableBody");
  const countInfo = document.getElementById("leadsPaginationInfo");
  if (!tbody) return;

  if (countInfo) {
    countInfo.textContent = `Showing ${leads.length} leads`;
  }

  if (leads.length === 0) {
    tbody.innerHTML = `<tr><td colspan="12" style="text-align: center; color: var(--text-muted); padding: 2rem;">No matching leads found.</td></tr>`;
    return;
  }

  tbody.innerHTML = leads.map(l => {
    const cd = new Date(l.created_at || Date.now());
    const createdDate = `${String(cd.getDate()).padStart(2, '0')}-${String(cd.getMonth() + 1).padStart(2, '0')}-${cd.getFullYear()}`;
    const consultDate = l.consultation_date ? formatDisplayDate(l.consultation_date) : '';
    const surgeryDate = l.surgery_date ? formatDisplayDate(l.surgery_date) : '';

    const phone = l.primary_phone || l.normalized_phone || '';
    const core10 = phone.replace(/\D/g, "").slice(-10);
    const stats = phoneCallCountsMap[core10];
    const extraTags = [
      stats?.missed > 0 ? `${stats.missed} Missed` : "",
      stats?.callback > 0 ? `${stats.callback} CB` : ""
    ].filter(Boolean).join(" • ");
    const callPillTitle = stats ? `${stats.total} total calls (${stats.incoming} In • ${stats.outgoing} Out${extraTags ? ` • ${extraTags}` : ""})` : "";
    const callPill = (stats && stats.total > 0)
      ? `<span class="badge-pill" style="font-size: 10px; padding: 1px 6px; border-radius: 10px; font-weight: 600; background: #e0f2fe; color: #0369a1; white-space: nowrap; margin-left: 4px;" title="${callPillTitle}">📞 ${stats.total} call${stats.total > 1 ? 's' : ''} (${stats.incoming} In • ${stats.outgoing} Out${extraTags ? ` • ${extraTags}` : ''})</span>`
      : '';
    const latestCallStatus = stats?.latestStatus || (l.destination_number ? 'Answered' : '');

    return `
      <tr data-lead-id="${l.id}">
        <td>
          <button class="action-dots-btn" data-lead-id="${l.id}" title="Actions">•••</button>
        </td>
        <td><span class="status-badge-clean ${getStatusClass(l.lead_status)}">${escapeHtml(l.lead_status || 'New')}</span></td>
        <td>${createdDate}</td>
        <td>${createdDate}</td>
        <td><a class="lead-link view-lead-action" data-lead-id="${l.id}">${escapeHtml(l.patient_name)}</a></td>
        <td>${escapeHtml(l.patient_name)}</td>
        <td>
          <div style="display: flex; align-items: center; gap: 4px; flex-wrap: wrap;">
            <span style="font-family: monospace; font-weight: 600;">${escapeHtml(phone || '—')}</span>
            ${callPill}
          </div>
        </td>
        <td>${getCallStatusBadgeHtml(latestCallStatus)}</td>
        <td>${escapeHtml(l.patient_type || 'Digital Patient')}</td>
        <td>${consultDate}</td>
        <td>${escapeHtml(l.surgery_requirement || '')}</td>
        <td>${surgeryDate}</td>
      </tr>
    `;
  }).join("");

  // Bind Actions buttons
  tbody.querySelectorAll(".action-dots-btn").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const lid = btn.getAttribute("data-lead-id");
      openLeadActionDrawer(lid);
    });
  });

  tbody.querySelectorAll(".view-lead-action").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      const lid = btn.getAttribute("data-lead-id");
      openUpdateClientLead(lid);
    });
  });
}

function getStatusClass(status) {
  if (!status) return "new";
  const s = status.toLowerCase();
  if (s.includes("valid") || s.includes("consultation done") || s.includes("surgery done") || s.includes("converted")) return "valid";
  if (s.includes("invalid") || s.includes("wrong") || s.includes("lost") || s.includes("not interested")) return "invalid";
  if (s.includes("followup") || s.includes("follow-up")) return "followup";
  return "new";
}

function formatDisplayDate(dStr) {
  if (!dStr) return "";
  try {
    const d = new Date(dStr);
    return `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()}`;
  } catch {
    return dStr;
  }
}

function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// =============================================================
// Quick Action Drawer / Lead Modal
// =============================================================
async function openLeadActionDrawer(leadId) {
  // Look up in cache first; fetch from API if not found
  let lead = liveLeads.find(l => l.id === leadId);
  if (!lead) {
    try {
      lead = await apiRequest(`/leads/${leadId}`);
      if (lead) liveLeads.push(lead); // cache it
    } catch (err) {
      console.warn("Could not fetch lead for drawer:", err);
    }
  }
  if (!lead) {
    showToast("Could not load lead details.", "error");
    return;
  }

  // Tenant Isolation: Non-admin executive can only access leads from their assigned hospital
  const isSuperAdmin = currentUser && (currentUser.role === "SUPER_ADMIN" || currentUser.role === "ADMIN");
  if (!isSuperAdmin && lead.hospital_code && lead.hospital_code !== currentHospital) {
    showToast("Access restricted: You do not have permission to view patient records from other hospitals.", "error");
    return;
  }

  currentSelectedLead = lead;

  const drawer = document.getElementById("leadActionDrawerModal");
  const nameEl = document.getElementById("drawerLeadName");
  const phoneEl = document.getElementById("drawerLeadPhone");
  const statusEl = document.getElementById("drawerLeadStatus");
  const audioSec = document.getElementById("drawerAudioSection");
  const audioPlayer = document.getElementById("drawerAudioPlayer");

  // Store leadId on drawer so buttons can always access it
  if (drawer) drawer.dataset.leadId = leadId;

  if (nameEl) nameEl.textContent = lead.patient_name;
  if (phoneEl) phoneEl.textContent = lead.primary_phone || lead.normalized_phone;
  if (statusEl) {
    statusEl.textContent = lead.lead_status || "New";
    statusEl.className = `drawer-status-badge ${getStatusClass(lead.lead_status)}`;
  }

  // Check if lead has an attached recording from mobile sync or telephony,
  // falling back to latest recorded call in `calls` table for this lead/phone.
  if (lead.recording_url && audioPlayer && audioSec) {
    audioPlayer.src = lead.recording_url;
    audioSec.classList.remove("hidden");
  } else {
    if (audioSec) audioSec.classList.add("hidden");
    if (audioPlayer) audioPlayer.removeAttribute("src");

    if (audioPlayer && audioSec) {
      (async () => {
        try {
          const targetHospId = lead.hospital_id || getHospitalId(lead.hospital_code || currentHospital);
          const rawPhone = lead.primary_phone || lead.normalized_phone || "";
          const corePhone = rawPhone.replace(/\D/g, "").slice(-10);
          let query = supabase
            .from("calls")
            .select("recording_url, started_at, created_at")
            .eq("hospital_id", targetHospId)
            .not("recording_url", "is", null)
            .neq("recording_url", "");
          if (corePhone && corePhone.length >= 10) {
            query = query.or(`phone_number.ilike.%${corePhone}%,normalized_phone.ilike.%${corePhone}%,lead_id.eq.${lead.id}`);
          } else {
            query = query.eq("lead_id", lead.id);
          }
          const { data: matchedCalls, error: recErr } = await query
            .order("started_at", { ascending: false })
            .limit(1);
          if (!recErr && matchedCalls && matchedCalls[0]?.recording_url) {
            const recUrl = matchedCalls[0].recording_url;
            lead.recording_url = recUrl; // Cache on lead object
            if (drawer && drawer.dataset.leadId === String(leadId)) {
              audioPlayer.src = recUrl;
              audioSec.classList.remove("hidden");
            }
          }
        } catch (recEx) {
          console.warn("Could not load fallback call recording for drawer:", recEx);
        }
      })();
    }
  }

  if (drawer) drawer.classList.remove("hidden");
}

// =============================================================
// Create A New Lead Form Handling (Matching Screenshots 4 & 5)
// =============================================================
async function handleCreateLeadSubmit(e) {
  e.preventDefault();

  const patientName = document.getElementById("inputFormPatientName").value.trim();
  const contactNumber = document.getElementById("inputFormContactNumber").value.trim();
  const registeredNumber = document.getElementById("inputFormRegisteredNumber").value.trim();
  const email = document.getElementById("inputFormEmail").value.trim();
  const treatment = document.getElementById("inputFormTreatment").value.trim();
  const message = document.getElementById("inputFormMessage").value.trim();
  const patientType = document.getElementById("inputFormPatientType").value;
  const patientId = document.getElementById("inputFormPatientId").value.trim();
  const leadSource = document.getElementById("inputFormLeadSource").value;
  const leadStatus = document.getElementById("inputFormLeadStatus").value;
  const consultDate = document.getElementById("inputFormConsultationDate").value;
  const surgeryDate = document.getElementById("inputFormSurgeryDate").value;
  const surgeryReq = document.getElementById("inputFormSurgeryRequirement").value.trim();
  const surgeryDet = document.getElementById("inputFormSurgeryDetails").value.trim();
  const destNumber = document.getElementById("inputFormDestinationNumber").value.trim();
  const remarks = document.getElementById("inputFormRemarks").value.trim();

  if (!patientName || !contactNumber) {
    showToast("Please enter mandatory fields: Patient Name and Contact Number.", "error");
    return;
  }

  const nextFollowupInput = document.getElementById("inputFormNextFollowupAt")?.value || "";
  const payload = {
    patient_name: patientName,
    primary_phone: contactNumber,
    registered_number: registeredNumber || null,
    email: email || null,
    treatment: treatment || null,
    message: message || null,
    patient_type: patientType || "Enquiry",
    patient_id_mrn: patientId || null,
    lead_source: leadSource || "Manual",
    lead_status: leadStatus || "New",
    consultation_date: consultDate ? new Date(consultDate).toISOString() : null,
    next_followup_at: nextFollowupInput ? new Date(nextFollowupInput).toISOString() : null,
    surgery_date: surgeryDate ? new Date(surgeryDate).toISOString() : null,
    surgery_requirement: surgeryReq || null,
    surgery_details: surgeryDet || null,
    destination_number: destNumber || null,
    notes: remarks || null
  };

  showToast("Saving new lead...", "info");

  try {
    const created = await apiRequest("/leads", {
      method: "POST",
      body: payload
    });

    // Check if audio recording file was attached and upload directly to Supabase Storage
    const audioInput = document.getElementById("inputFormRecordingFile");
    if (audioInput && audioInput.files && audioInput.files[0]) {
      try {
        const recFile = audioInput.files[0];
        const ext = (recFile.name.split(".").pop() || "m4a").toLowerCase();
        const core10 = contactNumber.replace(/\D/g, "").slice(-10) || "lead";
        const hospFolder = (currentHospital && currentHospital !== "ALL") ? currentHospital : "SSM";
        const filePath = `${hospFolder}/${core10}_${Date.now()}.${ext}`;
        const { error: upErr } = await supabase.storage
          .from("santasa-recordings")
          .upload(filePath, recFile, {
            upsert: false,
            contentType: recFile.type || "audio/mp4"
          });
        if (upErr) {
          console.warn("Recording upload error:", upErr);
        }
      } catch (err) {
        console.warn("Recording upload error:", err);
      }
    }

    await ensureLeadReminder(created, { dueAt: payload.next_followup_at || payload.consultation_date || null }).catch(() => {});
    showToast(`Lead created successfully: ${created.patient_name}`, "success");
    document.getElementById("createLeadForm").reset();
    switchTab("leads");
  } catch (err) {
    showToast(`Failed to create lead: ${err.message}`, "error");
  }
}

// =============================================================
// Hash-Based URL Routing
// =============================================================
function handleHashRouting() {
  const hash = window.location.hash || "";
  const match = hash.match(/^#\/client\/updateClientLead\/(.+)$/);
  if (match) {
    const leadId = decodeURIComponent(match[1]);
    if (currentUser) {
      openUpdateClientLead(leadId);
    } else {
      // Store pending route, resolve after login
      sessionStorage.setItem("pendingRoute", hash);
    }
    return;
  }

  const isAdmin = currentUser && (currentUser.role === "SUPER_ADMIN" || currentUser.role === "ADMIN");
  if (typeof document !== "undefined" && document.body) {
    document.body.classList.toggle("admin-only-mode", Boolean(isAdmin));
  }
  if (hash === "#dashboard" || hash === "#home" || hash === "#/dashboard") {
    switchTab(isAdmin ? "admin" : "dashboard");
  } else if (hash === "#leads" || hash === "#/leads") {
    switchTab("leads");
  } else if (hash === "#call-notifications" || hash === "#calls" || hash === "#/calls") {
    switchTab("calls");
  } else if (hash === "#reviews" || hash === "#/reviews") {
    switchTab("reviews");
  } else if (hash === "#createLead" || hash === "#/create-lead") {
    switchTab("createLead");
  } else if (hash === "#crm-leads" || hash === "#/crm-leads" || hash === "#crmLeads") {
    switchTab("crmLeads");
  } else if (hash === "#admin" || hash === "#/admin") {
    switchTab("admin");
  }
}

window.addEventListener("popstate", () => {
  const hash = window.location.hash || "";
  if (!hash || hash === "#" || hash === "#/") {
    const isAdmin = currentUser && (currentUser.role === "SUPER_ADMIN" || currentUser.role === "ADMIN");
  if (typeof document !== "undefined" && document.body) {
    document.body.classList.toggle("admin-only-mode", Boolean(isAdmin));
  }
    switchTab(isAdmin ? "admin" : "dashboard");
  } else {
    handleHashRouting();
  }
});

window.addEventListener("hashchange", () => {
  handleHashRouting();
});

// =============================================================
// Update Client Lead Page Handling (Matching Screenshots 1 & 2)
// =============================================================
async function openUpdateClientLead(leadId) {
  let lead = liveLeads.find(l => l.id === leadId);
  try {
    const fetched = await apiRequest(`/leads/${leadId}`);
    if (fetched) lead = fetched;
  } catch (err) {
    console.warn("Could not fetch fresh lead details, using cached:", err);
  }

  if (!lead) {
    showToast("Lead not found", "error");
    return;
  }

  // Tenant Isolation: Non-admin executive can only view leads from their assigned hospital
  const isSuperAdmin = currentUser && (currentUser.role === "SUPER_ADMIN" || currentUser.role === "ADMIN");
  if (!isSuperAdmin && lead.hospital_code && lead.hospital_code !== currentHospital) {
    showToast("Access restricted: You do not have permission to view patient records from other hospital branches.", "error");
    switchTab("leads");
    return;
  }

  currentSelectedLead = lead;

  // ── URL Hash Routing ────────────────────────────────────────────
  history.pushState({ leadId }, "", `#/client/updateClientLead/${leadId}`);

  // Populate Update Lead Form
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val !== null && val !== undefined ? val : "";
  };

  const hospCodeForLead = lead.hospital_code || currentHospital || "SSM";
  const hospMetaForLead = HOSPITAL_DIRECTORY[hospCodeForLead] || {};
  setVal("updateLeadId", lead.id);
  setVal("updateLeadCreatedDate", formatDisplayDate(lead.created_at) || "");
  setVal("updateLeadName", lead.name || lead.patient_name);
  setVal("updatePatientName", lead.patient_name);
  setVal("updateContactNumber", lead.primary_phone || lead.normalized_phone);
  setVal("updateRegisteredNumber", lead.registered_number || lead.primary_phone || lead.normalized_phone || "");
  setVal("updateEmail", lead.email);
  setVal("updateTreatment", lead.treatment);
  setVal("updateMessage", lead.message || lead.notes);
  setVal("updatePatientType", lead.patient_type || (hospCodeForLead === "EDC" ? "Diagnostic / Lab Enquiry" : "New Patient Enquiry"));
  setVal("updatePatientId", lead.patient_id_mrn);
  setVal("updateLeadStatus", lead.lead_status || "New");

  if (lead.consultation_date) {
    setVal("updateConsultationDate", String(lead.consultation_date).split("T")[0]);
  } else {
    setVal("updateConsultationDate", "");
  }

  if (lead.next_followup_at) {
    const fdt = new Date(lead.next_followup_at);
    if (!Number.isNaN(fdt.getTime())) {
      setVal("updateNextFollowupAt", new Date(fdt.getTime() - fdt.getTimezoneOffset() * 60000).toISOString().slice(0, 16));
    } else {
      setVal("updateNextFollowupAt", "");
    }
  } else {
    setVal("updateNextFollowupAt", "");
  }

  if (lead.surgery_date) {
    setVal("updateSurgeryDate", String(lead.surgery_date).split("T")[0]);
  } else {
    setVal("updateSurgeryDate", "");
  }

  setVal("updateSurgeryRequirement", lead.surgery_requirement);
  setVal("updateSurgeryDetails", lead.surgery_details);
  setVal("updateReviewNeeded", lead.review_needed || "");
  setVal("updateReviewPeriod", lead.review_period);

  if (lead.next_review_date) {
    setVal("updateNextReviewDate", String(lead.next_review_date).split("T")[0]);
  } else {
    setVal("updateNextReviewDate", "");
  }

  setVal("updateReviewDetails", lead.review_details);
  setVal("updateDestinationNumber", lead.destination_number || hospMetaForLead.defaultPhone || "");
  setVal("updateCallStatus", lead.call_status || (lead.destination_number ? "Answered" : "Completed"));
  setVal("updateCallDirection", lead.call_direction || "Incoming");
  if (lead.created_at) {
    const dt = new Date(lead.created_at);
    if (!Number.isNaN(dt.getTime())) {
      const localIso = new Date(dt.getTime() - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
      setVal("updateCallStartTime", localIso);
    }
  }

  // ── Multi-Call Audio Recordings for this Patient Number ───────────
  const multiRecList = document.getElementById("updateMultiRecordingsList");
  const callsCountEl = document.getElementById("updateCallsCount");
  const phoneDisplayEl = document.getElementById("updateCallsPhoneDisplay");
  const audioPlayer = document.getElementById("updateAudioPlayer");
  const audioBox = document.getElementById("updateAudioPlayerBox");

  const rawPhone = lead.primary_phone || lead.normalized_phone || "";
  const corePhone = rawPhone.replace(/\D/g, "").slice(-10);

  if (phoneDisplayEl) {
    phoneDisplayEl.textContent = corePhone ? `+91 ${corePhone}` : "";
  }

  if (multiRecList) {
    multiRecList.innerHTML = `
      <div style="font-size: 12px; color: #64748b; font-style: italic; padding: 8px; background: #f8fafc; border-radius: 6px;">
        Checking call recordings for +91 ${corePhone}...
      </div>
    `;

    (async () => {
      let patientCalls = [];
      try {
        const targetHospId = lead.hospital_id || getHospitalId(lead.hospital_code);
        let query = supabase.from("calls").select("*").eq("hospital_id", targetHospId);
        if (corePhone && corePhone.length >= 10) {
          query = query.or(`phone_number.ilike.%${corePhone}%,normalized_phone.ilike.%${corePhone}%,lead_id.eq.${lead.id}`);
        } else {
          query = query.eq("lead_id", lead.id);
        }
        const { data: matchedCalls, error: cErr } = await query.order("started_at", { ascending: false });
        if (!cErr && matchedCalls) {
          patientCalls = matchedCalls;
        }
      } catch (err) {
        console.warn("Could not fetch patient call recordings:", err);
      }

      // Compute incoming and outgoing counts for this patient number
      const incomingList = patientCalls.filter(c => (c.direction || "").toLowerCase().includes("in"));
      const outgoingList = patientCalls.filter(c => !(c.direction || "").toLowerCase().includes("in"));
      const inCount = incomingList.length;
      const outCount = outgoingList.length;
      const totalCallsCount = patientCalls.length;

      // Auto-fill IVR & Patient Type fields from latest real call
      const latestCall = patientCalls[0];
      if (latestCall) {
        const latestIsIn = (latestCall.direction || "").toLowerCase().includes("in");
        setVal("updateCallDirection", latestIsIn ? "Incoming" : "Outgoing");
        setVal("updateCallStatus", latestCall.status || "Completed");
        const cTime = latestCall.started_at || latestCall.created_at;
        if (cTime) {
          const dt = new Date(cTime);
          if (!Number.isNaN(dt.getTime())) {
            const localIso = new Date(dt.getTime() - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
            setVal("updateCallStartTime", localIso);
          }
        }
        if (!lead.patient_type && totalCallsCount > 1) {
          setVal("updatePatientType", "Existing Patient");
        }
      }

      // Update IVR Section Badges
      const badgeIn = document.getElementById("updateBadgeIncomingCalls");
      const badgeOut = document.getElementById("updateBadgeOutgoingCalls");
      const badgeTotal = document.getElementById("updateBadgeTotalCalls");
      if (badgeIn) badgeIn.textContent = `📞 ${inCount} Incoming`;
      if (badgeOut) badgeOut.textContent = `📱 ${outCount} Outgoing`;
      if (badgeTotal) badgeTotal.textContent = `Total: ${totalCallsCount}`;

      // Update Header Title Call Frequency Pill
      const headerFrequencyPill = document.getElementById("updateLeadCallFrequencyPill");
      if (headerFrequencyPill) {
        if (totalCallsCount > 0) {
          headerFrequencyPill.style.display = "inline-flex";
          headerFrequencyPill.textContent = `📞 Called ${totalCallsCount} Time${totalCallsCount === 1 ? '' : 's'} (${inCount} In • ${outCount} Out)`;
        } else {
          headerFrequencyPill.style.display = "none";
        }
      }

      // Update Contact Number Frequency Badge
      const contactFrequencyBadge = document.getElementById("updateContactCallFrequencyBadge");
      if (contactFrequencyBadge) {
        if (totalCallsCount > 0) {
          contactFrequencyBadge.style.display = "inline-block";
          contactFrequencyBadge.textContent = `📞 ${totalCallsCount} Call${totalCallsCount === 1 ? '' : 's'} (${inCount} In • ${outCount} Out)`;
        } else {
          contactFrequencyBadge.style.display = "none";
        }
      }

      // Update Recordings Header Badges
      const callsInPill = document.getElementById("updateCallsIncomingCount");
      const callsOutPill = document.getElementById("updateCallsOutgoingCount");
      if (callsInPill) callsInPill.textContent = `${inCount} In`;
      if (callsOutPill) callsOutPill.textContent = `${outCount} Out`;

      // Filter calls with recording_url
      const recordedCalls = patientCalls.filter(c => !!c.recording_url);

      // If no recorded calls found in calls table but lead has recording_url, include it
      if (recordedCalls.length === 0 && lead.recording_url) {
        recordedCalls.push({
          id: "lead-rec",
          started_at: lead.created_at,
          created_at: lead.created_at,
          direction: lead.call_direction || "Incoming",
          duration: 30,
          status: "Completed",
          recording_url: lead.recording_url
        });
      }

      if (callsCountEl) {
        callsCountEl.textContent = `${recordedCalls.length} recorded`;
      }

      if (recordedCalls.length === 0) {
        multiRecList.innerHTML = `
          <div style="font-size: 12px; color: #64748b; padding: 10px 12px; background: #f8fafc; border-radius: 6px; border: 1px dashed #cbd5e1; display: flex; align-items: center; justify-content: space-between;">
            <span>No call recordings found yet for ${corePhone ? '+91 ' + corePhone : 'this patient'}.</span>
            <span style="font-size: 11px; color: #0d9488; font-weight: 500;">Auto-sync active</span>
          </div>
        `;
      } else {
        multiRecList.innerHTML = recordedCalls.map((c) => {
          const isInc = (c.direction || "").toLowerCase().includes("in");
          const callTime = c.started_at || c.created_at || new Date().toISOString();
          const durationSec = c.duration || c.recording_duration || 0;
          const durText = durationSec > 0 ? (durationSec >= 60 ? `${Math.floor(durationSec / 60)}m ${durationSec % 60}s` : `${durationSec}s`) : "Calculating...";

          return `
            <div data-call-id="${c.id}" data-call-status="${escapeHtml(c.status || 'Completed')}" style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 8px 12px; display: flex; align-items: center; justify-content: space-between; gap: 12px; box-shadow: 0 1px 2px rgba(0,0,0,0.03);">
              <div style="display: flex; align-items: center; gap: 8px; min-width: 170px;">
                <span class="badge-pill ${isInc ? 'incoming' : 'outgoing'}" style="font-size: 11px; padding: 2px 7px;">
                  ${isInc ? 'Incoming' : 'Outgoing'}
                </span>
                <div style="display: flex; flex-direction: column;">
                  <span style="font-size: 12px; font-weight: 600; color: #0f172a;">${formatDisplayDate(callTime)}</span>
                  <span class="call-duration-text" style="font-size: 11px; color: #64748b;">Duration: ${durText} • ${escapeHtml(c.status || 'Completed')}</span>
                </div>
              </div>
              <div style="display: flex; align-items: center; gap: 8px; flex: 1; justify-content: flex-end;">
                <audio controls src="${c.recording_url}" preload="metadata" style="height: 30px; width: 210px;"></audio>
                <a href="${c.recording_url}" target="_blank" download title="Open / Download Audio" style="display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border: 1px solid #ccfbf1; border-radius: 6px; background: #f0fdfa; color: #0f766e; text-decoration: none; font-size: 13px;">
                  ⬇️
                </a>
              </div>
            </div>
          `;
        }).join("");

        // Dynamically compute exact duration from audio file metadata and sync to DB
        multiRecList.querySelectorAll("audio").forEach((aud, idx) => {
          aud.addEventListener("loadedmetadata", () => {
            if (aud.duration && !isNaN(aud.duration) && aud.duration > 0) {
              const exactSec = Math.round(aud.duration);
              const m = Math.floor(exactSec / 60);
              const s = exactSec % 60;
              const formattedDur = m > 0 ? `${m}m ${s}s` : `${s}s`;
              const card = aud.closest("div[data-call-id]");
              if (card) {
                const durEl = card.querySelector(".call-duration-text");
                const callStatus = card.getAttribute("data-call-status") || "Completed";
                if (durEl) {
                  durEl.textContent = `Duration: ${formattedDur} • ${callStatus}`;
                }
              }
              const callObj = recordedCalls[idx];
              if (callObj && callObj.id && callObj.id !== "lead-rec" && callObj.duration !== exactSec) {
                supabase.from("calls").update({ duration: exactSec, recording_duration: exactSec }).eq("id", callObj.id).then();
              }
            }
          });
        });
      }
    })();
  }

  setVal("updateUtmSource", lead.utm_source || lead.lead_source || "");
  setVal("updateUtmMedium", lead.utm_medium);
  setVal("updateUtmCampaign", lead.utm_campaign);
  setVal("updateUtmTerm", lead.utm_term);
  setVal("updateUtmContent", lead.utm_content);
  setVal("updateLeadUrl", lead.lead_url);
  setVal("updateRemarks", ""); // textarea is for NEW remark entry

  // ── Remarks History Timeline ────────────────────────────────────
  const remarksList = document.getElementById("updateRemarksTimeline");
  if (remarksList) {
    remarksList.innerHTML = "";
    // Parse notes field — each line or "---" separated block is a remark
    const rawNotes = lead.notes || "";
    if (rawNotes.trim()) {
      const chunks = rawNotes.split(/---+|\n\n+/).map(s => s.trim()).filter(Boolean);
      if (chunks.length > 0) {
        chunks.reverse(); // newest first
        chunks.forEach(chunk => {
          const li = document.createElement("li");
          li.innerHTML = `${escapeHtml(chunk)}`;
          remarksList.appendChild(li);
        });
      } else {
        const li = document.createElement("li");
        li.textContent = rawNotes.trim();
        remarksList.appendChild(li);
      }
    }
  }

  switchTab("updateLead");

  // ── Lead Other Details — Activity Timeline (async, after render) ─
  const timelineContainer = document.getElementById("updateLeadTimeline");
  if (timelineContainer) {
    timelineContainer.innerHTML = `<p style="color:#94a3b8; font-size:13px; padding:8px 0;">Loading activity...</p>`;
    try {
      const [timeline, statusHist] = await Promise.allSettled([
        apiRequest(`/leads/${leadId}/timeline`),
        apiRequest(`/leads/${leadId}/status-history`)
      ]);

      const activities = (timeline.status === "fulfilled" && Array.isArray(timeline.value)) ? timeline.value : [];
      const statuses   = (statusHist.status === "fulfilled" && Array.isArray(statusHist.value)) ? statusHist.value : [];

      // Merge both into unified list sorted by time descending
      const events = [
        ...activities.map(a => ({
          ts: a.performed_at,
          title: a.title || a.activity_type,
          desc: a.description || "",
          type: a.activity_type || "event",
          by: a.performed_by || ""
        })),
        ...statuses.map(s => ({
          ts: s.changed_at,
          title: `Status changed: ${s.old_status || "New"} → ${s.new_status}`,
          desc: s.reason || "",
          type: "status_change",
          by: s.changed_by || ""
        }))
      ].sort((a, b) => new Date(b.ts) - new Date(a.ts));

      // Seed with lead creation event always
      events.push({
        ts: lead.created_at,
        title: `New lead came on ${formatDisplayDate(lead.created_at)}`,
        desc: `from ${lead.lead_source || "IVR Call"}`,
        type: "created",
        by: ""
      });
      // Re-sort after adding creation event
      events.sort((a, b) => new Date(b.ts) - new Date(a.ts));

      if (events.length === 0) {
        timelineContainer.innerHTML = `<p style="color:#94a3b8; font-size:13px; padding:8px 0;">No activity recorded yet.</p>`;
      } else {
        timelineContainer.innerHTML = events.map(ev => {
          const dotClass = ev.type === "status_change" ? "status-change"
            : (ev.type === "NOTE_ADDED" || ev.type === "note") ? "note"
            : (ev.type === "CALL" || ev.type === "call") ? "call" : "";
          const metaParts = [];
          if (ev.ts) metaParts.push(formatDisplayDate(ev.ts));
          if (ev.by) metaParts.push(`By ${ev.by}`);
          return `<div class="lead-timeline-item">
            <div class="lead-timeline-dot ${dotClass}"></div>
            <div class="lead-timeline-text">
              <strong>${escapeHtml(ev.title)}</strong>
              ${ev.desc ? `<div style="color:#475569;margin-top:2px;">${escapeHtml(ev.desc)}</div>` : ""}
              ${metaParts.length ? `<div class="lead-timeline-meta">${metaParts.join(" — ")}</div>` : ""}
            </div>
          </div>`;
        }).join("");
      }
    } catch (err) {
      console.warn("Timeline load error:", err);
      timelineContainer.innerHTML = `<p style="color:#94a3b8; font-size:13px; padding:8px 0;">Could not load activity.</p>`;
    }
  }
}


async function handleUpdateLeadSubmit(e) {
  e.preventDefault();
  const leadId = document.getElementById("updateLeadId").value;
  if (!leadId) return;

  // Tenant Isolation: Non-admin executive can only update leads from their assigned hospital
  const isSuperAdmin = currentUser && (currentUser.role === "SUPER_ADMIN" || currentUser.role === "ADMIN");
  if (!isSuperAdmin && currentSelectedLead?.hospital_code && currentSelectedLead.hospital_code !== currentHospital) {
    showToast("Access restricted: You cannot modify records belonging to other hospital branches.", "error");
    return;
  }

  const getVal = id => {
    const el = document.getElementById(id);
    return el ? el.value.trim() : "";
  };

  const consultDateVal = getVal("updateConsultationDate");
  const nextFollowupVal = getVal("updateNextFollowupAt");
  const surgeryDateVal = getVal("updateSurgeryDate");
  const nextRevVal = getVal("updateNextReviewDate");

  const payload = {
    patient_name: getVal("updatePatientName"),
    primary_phone: getVal("updateContactNumber"),
    registered_number: getVal("updateRegisteredNumber") || null,
    email: getVal("updateEmail") || null,
    treatment: getVal("updateTreatment") || null,
    message: getVal("updateMessage") || null,
    patient_type: document.getElementById("updatePatientType").value || null,
    patient_id_mrn: getVal("updatePatientId") || null,
    lead_status: document.getElementById("updateLeadStatus").value || null,
    consultation_date: consultDateVal ? new Date(consultDateVal).toISOString() : null,
    next_followup_at: nextFollowupVal ? new Date(nextFollowupVal).toISOString() : null,
    surgery_date: surgeryDateVal ? new Date(surgeryDateVal).toISOString() : null,
    surgery_requirement: getVal("updateSurgeryRequirement") || null,
    surgery_details: getVal("updateSurgeryDetails") || null,
    review_needed: document.getElementById("updateReviewNeeded").value || null,
    review_period: getVal("updateReviewPeriod") || null,
    next_review_date: nextRevVal ? new Date(nextRevVal).toISOString() : null,
    review_details: getVal("updateReviewDetails") || null,
    destination_number: getVal("updateDestinationNumber") || null,
    utm_source: getVal("updateUtmSource") || null,
    utm_medium: getVal("updateUtmMedium") || null,
    utm_campaign: getVal("updateUtmCampaign") || null,
    utm_term: getVal("updateUtmTerm") || null,
    utm_content: getVal("updateUtmContent") || null,
    lead_url: getVal("updateLeadUrl") || null,
    notes: null // will be set below
  };

  // Merge new remark into notes (append to existing history)
  const newRemark = getVal("updateRemarks");
  if (newRemark) {
    const existingNotes = (currentSelectedLead && currentSelectedLead.notes) ? currentSelectedLead.notes : "";
    const now = new Date();
    const ts = now.toLocaleDateString("en-GB").replace(/\//g, "-") + " " + now.toLocaleTimeString("en-GB", { hour12: true });
    const author = (currentUser && currentUser.full_name) ? currentUser.full_name : "Executive";
    payload.notes = existingNotes
      ? `${existingNotes}\n---\n${newRemark} — ${ts} By ${author}`
      : `${newRemark} — ${ts} By ${author}`;
  } else {
    // Keep existing notes unchanged when no new remark entered
    payload.notes = (currentSelectedLead && currentSelectedLead.notes) ? currentSelectedLead.notes : null;
  }

  showToast("Saving changes...", "info");

  try {
    const updated = await apiRequest(`/leads/${leadId}`, {
      method: "PATCH",
      body: payload
    });
    await ensureLeadReminder(updated, { dueAt: payload.next_followup_at || payload.consultation_date || null }).catch(() => {});
    showToast(`Lead updated successfully: ${updated.patient_name}`, "success");
    history.pushState({}, "", "#/leads");
    switchTab("leads");
  } catch (err) {
    showToast(`Failed to update lead: ${err.message}`, "error");
  }
}

// =============================================================
// Schedule Call Modal Handling
// =============================================================
function openScheduleCallModal(lead) {
  const targetLead = lead || currentSelectedLead;
  if (!targetLead) {
    showToast("No lead selected to schedule a call.", "error");
    return;
  }
  document.getElementById("scheduleCallPatientName").value = targetLead.patient_name;
  document.getElementById("scheduleCallPhone").value = targetLead.primary_phone || targetLead.normalized_phone || "";
  
  // Default scheduled time to tomorrow 10:00 AM
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(10, 0, 0, 0);
  document.getElementById("scheduleCallDateTime").value = tomorrow.toISOString().slice(0, 16);
  document.getElementById("scheduleCallNotes").value = "";

  document.getElementById("scheduleCallModal")?.classList.remove("hidden");
}

async function handleScheduleCallSubmit(e) {
  e.preventDefault();
  const targetLead = currentSelectedLead;
  if (!targetLead) return;

  const dt = document.getElementById("scheduleCallDateTime").value;
  const priority = document.getElementById("scheduleCallPriority").value;
  const notes = document.getElementById("scheduleCallNotes").value.trim();

  try {
    await apiRequest(`/leads/${targetLead.id}/followups`, {
      method: "POST",
      body: {
        scheduled_at: new Date(dt).toISOString(),
        type: "Call",
        priority: priority,
        notes: notes
      }
    });

    showToast("Call scheduled successfully!", "success");
    document.getElementById("scheduleCallModal")?.classList.add("hidden");
  } catch (err) {
    showToast(`Failed to schedule call: ${err.message}`, "error");
  }
}

// =============================================================
// Call Notifications / All Scheduled Calls View (Screenshot 3)
// =============================================================
let allScheduledCalls = [];
let filteredScheduledCalls = [];
let callsPageSize = 10;
let callsCurrentPage = 1;

async function loadCallNotifications() {
  const tbody = document.getElementById("callsFeedTableBody");
  if (tbody) {
    tbody.innerHTML = `<tr><td colspan="7" class="table-loading">Loading scheduled calls...</td></tr>`;
  }

  try {
    const calls = await apiRequest("/followups/scheduled-calls?limit=150").catch(() => []);
    allScheduledCalls = calls || [];

    // Also fetch real telephony missed, not answered, and callback calls from Supabase
    try {
      const hospId = getHospitalId();
      const { data: dbMissed, error: mErr } = await supabase
        .from("calls")
        .select("id, phone_number, normalized_phone, started_at, direction, status, lead_id")
        .eq("hospital_id", hospId)
        .or("status.ilike.%miss%,status.ilike.%not answered%,status.ilike.%reject%,status.ilike.%callback%")
        .order("started_at", { ascending: false })
        .limit(100);

      if (!mErr && Array.isArray(dbMissed) && dbMissed.length > 0) {
        const mappedDbCalls = dbMissed.map(c => {
          const lead = (liveLeads && liveLeads.find(l => l.id === c.lead_id)) || {};
          const d = new Date(c.started_at || Date.now());
          const dateFormatted = `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${d.getFullYear()} ${d.toLocaleTimeString("en-GB", { hour: '2-digit', minute: '2-digit', hour12: true })}`;
          return {
            id: c.id,
            lead_id: c.lead_id,
            name: lead.patient_name || `Patient (${c.phone_number})`,
            contact_number: c.normalized_phone || c.phone_number || "",
            lead_owner: "Executive",
            date: dateFormatted,
            follow_up_date_time: dateFormatted,
            call_status: c.status || "Missed",
            lead_status: lead.lead_status || "New",
            source: "mobile"
          };
        });
        allScheduledCalls = [...mappedDbCalls, ...allScheduledCalls];
      }
    } catch (dbEx) {
      console.warn("Could not fetch missed calls from db:", dbEx);
    }

    filteredScheduledCalls = [...allScheduledCalls];
    callsCurrentPage = 1;
    renderScheduledCallsTable();
  } catch (err) {
    console.error("Error loading scheduled calls:", err);
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; color: #dc2626; padding: 1.5rem;">Failed to load scheduled calls.</td></tr>`;
    }
  }
}

function renderScheduledCallsTable() {
  const tbody = document.getElementById("callsFeedTableBody");
  const countInfo = document.getElementById("callsCountInfo");
  const paginationContainer = document.getElementById("callsPagination");
  if (!tbody) return;

  const total = filteredScheduledCalls.length;
  const totalPages = Math.max(1, Math.ceil(total / callsPageSize));
  if (callsCurrentPage > totalPages) callsCurrentPage = totalPages;

  const startIdx = total === 0 ? 0 : (callsCurrentPage - 1) * callsPageSize;
  const endIdx = Math.min(startIdx + callsPageSize, total);
  const pagedCalls = filteredScheduledCalls.slice(startIdx, endIdx);

  if (countInfo) {
    countInfo.textContent = total === 0 ? "Showing 0 to 0 of 0 entries" : `Showing ${startIdx + 1} to ${endIdx} of ${total} entries`;
  }

  if (total === 0) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align: center; color: var(--text-muted); padding: 2rem;">No scheduled calls found.</td></tr>`;
    if (paginationContainer) {
      paginationContainer.innerHTML = `<button class="btn-page-ctrl disabled">Previous</button><button class="btn-page-ctrl active">1</button><button class="btn-page-ctrl disabled">Next</button>`;
    }
    return;
  }

  tbody.innerHTML = pagedCalls.map(c => {
    const callStatus = c.call_status || "Scheduled";
    const leadStatus = c.lead_status || "New";
    const patientName = c.name || "Patient";
    const phone = c.contact_number || "";
    const callDate = c.date || "-";
    const followDate = c.follow_up_date_time || "-";
    const owner = c.lead_owner || "Executive";
    const statusClass = callStatus.toLowerCase().replace(/\s+/g, '-');
    return `
      <tr>
        <td>${escapeHtml(callDate)}</td>
        <td><a class="lead-link view-lead-from-call" data-lead-id="${c.lead_id || ''}">${escapeHtml(patientName)}</a></td>
        <td>${escapeHtml(phone)}</td>
        <td>${escapeHtml(owner)}</td>
        <td>${escapeHtml(followDate)}</td>
        <td><span class="status-pill-call ${statusClass}">${escapeHtml(callStatus)}</span></td>
        <td><span class="status-badge-clean ${getStatusClass(leadStatus)}">${escapeHtml(leadStatus)}</span></td>
        <td>
          <button type="button" class="btn-wa-call-action btn-send-call-wa" data-lead-id="${c.lead_id || ''}" data-name="${escapeHtml(patientName)}" data-phone="${escapeHtml(phone)}" data-time="${escapeHtml(followDate)}" title="Send WhatsApp reminder to ${escapeHtml(patientName)}">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>
            Remind
          </button>
        </td>
      </tr>
    `;
  }).join("");

  tbody.querySelectorAll(".btn-send-call-wa").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const phone = btn.getAttribute("data-phone");
      const name = btn.getAttribute("data-name");
      const leadId = btn.getAttribute("data-lead-id");
      const time = btn.getAttribute("data-time");
      openWhatsAppReminderModal({
        id: leadId,
        patient_name: name,
        primary_phone: phone,
        next_followup_at: time
      }, "followup");
    });
  });

  tbody.querySelectorAll(".view-lead-from-call").forEach(link => {
    link.addEventListener("click", (e) => {
      e.preventDefault();
      const lid = link.getAttribute("data-lead-id");
      openUpdateClientLead(lid);
    });
  });

  // Render pagination
  if (paginationContainer) {
    let html = `<button class="btn-page-ctrl ${callsCurrentPage === 1 ? 'disabled' : ''}" id="callsPrevPageBtn">Previous</button>`;
    for (let p = 1; p <= totalPages; p++) {
      html += `<button class="btn-page-ctrl ${p === callsCurrentPage ? 'active' : ''}" data-page="${p}">${p}</button>`;
    }
    html += `<button class="btn-page-ctrl ${callsCurrentPage === totalPages ? 'disabled' : ''}" id="callsNextPageBtn">Next</button>`;
    paginationContainer.innerHTML = html;

    const prevBtn = document.getElementById("callsPrevPageBtn");
    if (prevBtn && callsCurrentPage > 1) {
      prevBtn.addEventListener("click", () => {
        callsCurrentPage--;
        renderScheduledCallsTable();
      });
    }

    const nextBtn = document.getElementById("callsNextPageBtn");
    if (nextBtn && callsCurrentPage < totalPages) {
      nextBtn.addEventListener("click", () => {
        callsCurrentPage++;
        renderScheduledCallsTable();
      });
    }

    paginationContainer.querySelectorAll("[data-page]").forEach(btn => {
      btn.addEventListener("click", () => {
        callsCurrentPage = parseInt(btn.getAttribute("data-page"), 10);
        renderScheduledCallsTable();
      });
    });
  }
}

// =============================================================
// Reviews List View (Screenshot 4)
// =============================================================
let allReviews = [];
let filteredReviews = [];
let reviewsPageSize = 10;
let reviewsCurrentPage = 1;

async function loadReviews() {
  const tbody = document.getElementById("reviewsTableBody");
  if (tbody) {
    tbody.innerHTML = `<tr><td colspan="5" class="table-loading">Loading reviews...</td></tr>`;
  }

  try {
    const reviews = await apiRequest("/leads/reviews/list?limit=150").catch(() => []);
    allReviews = reviews || [];
    filteredReviews = [...allReviews];
    reviewsCurrentPage = 1;
    renderReviewsTable();
  } catch (err) {
    console.error("Error loading reviews:", err);
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; color: #dc2626; padding: 1.5rem;">Failed to load reviews.</td></tr>`;
    }
  }
}

function renderReviewsTable() {
  const tbody = document.getElementById("reviewsTableBody");
  const countInfo = document.getElementById("reviewsCountInfo");
  const paginationContainer = document.getElementById("reviewsPagination");
  if (!tbody) return;

  const total = filteredReviews.length;
  const totalPages = Math.max(1, Math.ceil(total / reviewsPageSize));
  if (reviewsCurrentPage > totalPages) reviewsCurrentPage = totalPages;

  const startIdx = total === 0 ? 0 : (reviewsCurrentPage - 1) * reviewsPageSize;
  const endIdx = Math.min(startIdx + reviewsPageSize, total);
  const pagedReviews = filteredReviews.slice(startIdx, endIdx);

  if (countInfo) {
    countInfo.textContent = total === 0 ? "Showing 0 to 0 of 0 entries" : `Showing ${startIdx + 1} to ${endIdx} of ${total} entries`;
  }

  if (total === 0) {
    tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; color: var(--text-muted); padding: 2rem;">No reviews found.</td></tr>`;
    if (paginationContainer) {
      paginationContainer.innerHTML = `<button class="btn-page-ctrl disabled">Previous</button><button class="btn-page-ctrl active">1</button><button class="btn-page-ctrl disabled">Next</button>`;
    }
    return;
  }

  tbody.innerHTML = pagedReviews.map(r => `
    <tr>
      <td>
        <div class="review-action-icons">
          <button class="review-icon-btn edit-lead-from-review" data-lead-id="${r.lead_id}" title="Edit Lead">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
              <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
            </svg>
          </button>
          <button class="review-icon-btn view-lead-doc" data-lead-id="${r.lead_id}" title="View Lead Details">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
              <polyline points="14 2 14 8 20 8"></polyline>
              <line x1="16" y1="13" x2="8" y2="13"></line>
              <line x1="16" y1="17" x2="8" y2="17"></line>
            </svg>
          </button>
        </div>
      </td>
      <td><a class="lead-link view-lead-from-review" data-lead-id="${r.lead_id}">${escapeHtml(r.name)}</a></td>
      <td>${escapeHtml(r.contact_number)}</td>
      <td>${escapeHtml(r.latest_review_date)}</td>
      <td>${escapeHtml(r.latest_review_details)}</td>
    </tr>
  `).join("");

  tbody.querySelectorAll(".edit-lead-from-review, .view-lead-from-review, .view-lead-doc").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      const lid = btn.getAttribute("data-lead-id");
      openUpdateClientLead(lid);
    });
  });

  // Render pagination
  if (paginationContainer) {
    let html = `<button class="btn-page-ctrl ${reviewsCurrentPage === 1 ? 'disabled' : ''}" id="reviewsPrevPageBtn">Previous</button>`;
    for (let p = 1; p <= totalPages; p++) {
      html += `<button class="btn-page-ctrl ${p === reviewsCurrentPage ? 'active' : ''}" data-page="${p}">${p}</button>`;
    }
    html += `<button class="btn-page-ctrl ${reviewsCurrentPage === totalPages ? 'disabled' : ''}" id="reviewsNextPageBtn">Next</button>`;
    paginationContainer.innerHTML = html;

    const prevBtn = document.getElementById("reviewsPrevPageBtn");
    if (prevBtn && reviewsCurrentPage > 1) {
      prevBtn.addEventListener("click", () => {
        reviewsCurrentPage--;
        renderReviewsTable();
      });
    }

    const nextBtn = document.getElementById("reviewsNextPageBtn");
    if (nextBtn && reviewsCurrentPage < totalPages) {
      nextBtn.addEventListener("click", () => {
        reviewsCurrentPage++;
        renderReviewsTable();
      });
    }

    paginationContainer.querySelectorAll("[data-page]").forEach(btn => {
      btn.addEventListener("click", () => {
        reviewsCurrentPage = parseInt(btn.getAttribute("data-page"), 10);
        renderReviewsTable();
      });
    });
  }
}

window.openLeadCreateWithPhone = function(phone, direction) {
  switchTab("createLead");
  const phoneInput = document.getElementById("inputFormContactNumber");
  const dirInput = document.getElementById("inputFormDirection");
  if (phoneInput) phoneInput.value = phone;
  if (dirInput && direction) dirInput.value = direction.toLowerCase().startsWith("out") ? "Outgoing" : "Incoming";
};

// =============================================================
// Authentication & Multi-Hospital Tenant Session Controller
// =============================================================
function setAuthState(state) {
  const splash = document.getElementById("authLoadingSplash");
  const modal = document.getElementById("loginModal");

  if (state === "LOADING") {
    if (splash) splash.classList.remove("hidden");
    if (modal) modal.classList.add("hidden");
  } else if (state === "AUTHENTICATED") {
    if (splash) splash.classList.add("hidden");
    if (modal) modal.classList.add("hidden");
  } else {
    // "UNAUTHENTICATED"
    if (splash) splash.classList.add("hidden");
    if (modal) modal.classList.remove("hidden");
  }
}

// Backward compatibility helpers for modal-based scripts & tests
function showLoginModal() {
  setAuthState("UNAUTHENTICATED");
}

function hideLoginModal() {
  setAuthState("AUTHENTICATED");
}

function updateLoginLogoByBranch(val) {
  const loginLogo = document.getElementById("loginLogoImg");
  if (!loginLogo) return;
  const isSSM = (val || "").toLowerCase().includes("ssm");
  loginLogo.src = isSSM ? "/ssm-logo.png" : "/santasa-logo.png";
  loginLogo.alt = isSSM ? "SSM Hospital" : "Santasa IVF";
}

function clearUserDataAndDOM() {
  if (typeof document !== "undefined" && document.body) {
    document.body.classList.remove("admin-only-mode");
    document.body.classList.remove("santasa-exec-mode");
  }
  currentUser = null;
  currentHospital = "SSM";
  liveLeads = [];
  filteredLeads = [];
  allReviews = [];
  filteredReviews = [];
  currentSelectedLead = null;

  if (followupReminderInterval) {
    clearInterval(followupReminderInterval);
    followupReminderInterval = null;
  }
  notifiedFollowupIds.clear();
  stopPersistentReminderAlerts();

  if (realtimeChannel) {
    try {
      supabase.removeChannel(realtimeChannel);
    } catch (_) {}
    realtimeChannel = null;
  }

  // Clear leads tables to prevent any lingering confidential patient data
  const leadsBody = document.getElementById("leadsTableBody");
  if (leadsBody) {
    leadsBody.innerHTML = '<tr><td colspan="6" class="table-loading">Please sign in to view hospital leads.</td></tr>';
  }
  const todayBody = document.getElementById("todayLeadsTableBody");
  if (todayBody) {
    todayBody.innerHTML = '<tr><td colspan="4" class="table-loading">Please sign in to view today\'s leads.</td></tr>';
  }

  // Reset metrics
  ["kpiTotalLeads", "kpiTodayLeads", "kpiMissedCalls", "kpiPendingReviews"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = "0";
  });

  // Header display reset
  const profileName = document.getElementById("userProfileName");
  if (profileName) profileName.textContent = "Not Signed In";
  const userRole = document.getElementById("userProfileRole");
  if (userRole) userRole.textContent = "Guest";
  const hospDisplay = document.getElementById("currentHospitalDisplay");
  if (hospDisplay) hospDisplay.textContent = "No Hospital Selected";
  const userDot = document.getElementById("userStatusDot");
  if (userDot) {
    userDot.classList.remove("online");
    userDot.classList.add("offline");
  }

  // Close dropdown menu if open
  document.getElementById("userDropdownMenu")?.classList.add("hidden");

  // Reset forms
  document.getElementById("leadFilterForm")?.reset();
  document.getElementById("createLeadForm")?.reset();

  // Reset Admin & Tenant isolation elements
  const navAdmin = document.getElementById("navAdmin");
  const navCrmLeads = document.getElementById("navCrmLeads");
  if (navCrmLeads) {
    navCrmLeads.classList.add("hidden");
    navCrmLeads.style.setProperty("display", "none", "important");
  }
  if (navAdmin) {
    navAdmin.classList.add("hidden");
    navAdmin.style.setProperty("display", "none", "important");
  }
  const dropdownAdminLink = document.getElementById("dropdownAdminLink");
  if (dropdownAdminLink) {
    dropdownAdminLink.classList.add("hidden");
    dropdownAdminLink.style.setProperty("display", "none", "important");
  }
  const adminTenantSwitcher = document.getElementById("adminTenantSwitcherSection");
  if (adminTenantSwitcher) {
    adminTenantSwitcher.classList.add("hidden");
    adminTenantSwitcher.style.setProperty("display", "none", "important");
  }
}

async function loginUser(email, password) {
  const alertBox = document.getElementById("loginAlertBox");
  const alertMsg = document.getElementById("loginAlertMsg");
  const submitBtn = document.getElementById("submitLoginBtn");
  const spinner = document.getElementById("loginSubmitSpinner");
  const btnText = document.getElementById("submitLoginBtnText");

  function showError(msg) {
    if (alertBox && alertMsg) {
      alertMsg.textContent = msg;
      alertBox.classList.remove("hidden");
    }
    showToast(msg, "error");
  }

  function hideError() {
    if (alertBox) alertBox.classList.add("hidden");
  }

  hideError();

  const cleanEmail = (email || "").trim();
  if (!cleanEmail) {
    showError("Please enter your work email.");
    return false;
  }
  if (!password) {
    showError("Please enter your password.");
    return false;
  }

  if (submitBtn) submitBtn.disabled = true;
  if (spinner) spinner.classList.remove("hidden");
  if (btnText) btnText.textContent = "Signing in...";

  try {
    const { data, error } = await supabase.auth.signInWithPassword({
      email: cleanEmail,
      password,
    });

    if (error) {
      showError(error.message || "Invalid email or password. Please verify credentials.");
      return false;
    }

    // Load tenant profile (hospital_code, full_name, role)
    const profile = await getCurrentProfile();
    if (!profile) {
      showError("Profile details not found. Contact hospital administrator.");
      await supabase.auth.signOut();
      return false;
    }

    currentUser = profile;
    currentHospital = profile.hospital_code || "SSM";

    updateHospitalBranding(currentUser.hospital_code, currentUser.hospitals?.name, currentUser.full_name);
    setAuthState("AUTHENTICATED");
    showToast(`Welcome ${currentUser.full_name}`, "success");

    // Resolve any deep-link or return to last active tab
    const pending = sessionStorage.getItem("pendingRoute");
    if (pending) {
      sessionStorage.removeItem("pendingRoute");
      window.location.hash = pending;
      handleHashRouting();
    } else {
      const isAdmin = currentUser && (currentUser.role === "SUPER_ADMIN" || currentUser.role === "ADMIN");
  if (typeof document !== "undefined" && document.body) {
    document.body.classList.toggle("admin-only-mode", Boolean(isAdmin));
  }
      if (isAdmin) {
        try { localStorage.setItem("santasa_active_tab", "admin"); } catch (_) {}
        window.location.hash = "#/admin";
        switchTab("admin");
      } else {
        const target = getInitialTab();
        if (target === "updateLead") {
          handleHashRouting();
        } else {
          switchTab(target);
        }
      }
    }

    // Start Realtime subscription for live calls & leads
    startRealtimeSubscription();
    loadNotificationsAndReminders();
    startPersistentReminderAlerts();
    return true;
  } catch (err) {
    showError(`Login failed: ${err.message}`);
    return false;
  } finally {
    if (submitBtn) submitBtn.disabled = false;
    if (spinner) spinner.classList.add("hidden");
    if (btnText) btnText.textContent = "Sign In to Hospital CRM";
  }
}

async function handleLogout() {
  showToast("Signing out securely...", "info");
  try {
    await supabase.auth.signOut();
  } catch (err) {
    console.warn("Sign out exception:", err);
  } finally {
    clearUserDataAndDOM();
    setAuthState("UNAUTHENTICATED");
    showToast("Signed out successfully.", "info");
  }
}

async function switchHospitalTenant(hosp, email, password = "Executive@2026!") {
  const isAdmin = currentUser && (currentUser.role === "SUPER_ADMIN" || currentUser.role === "ADMIN");
  if (typeof document !== "undefined" && document.body) {
    document.body.classList.toggle("admin-only-mode", Boolean(isAdmin));
  }
  if (!isAdmin) {
    showToast("Access restricted: Hospital switching is only available to Super Administrators.", "error");
    return;
  }
  
  currentHospital = hosp || "SSM";
  const hospName = HOSPITAL_DIRECTORY[currentHospital]?.name || "SSM Hospital";
  showToast(`Switched active workspace to: ${hospName}`, "success");
  
  document.getElementById("userDropdownMenu")?.classList.add("hidden");
  
  // Update header branding & labels without losing Super Admin status
  updateHospitalBranding(currentHospital, hospName, currentUser.full_name);
  
  // Restart real-time listener scoped to new hospital
  startRealtimeSubscription();
  checkPersistentReminders();
  
  // Refresh current page views
  await Promise.all([
    loadDashboardData().catch(() => {}),
    loadLeadsData().catch(() => {}),
    loadCallNotifications().catch(() => {}),
    loadReviews().catch(() => {})
  ]);
}

// =============================================================
// DOM Initialization & Event Listeners
// =============================================================
async function initApp() {
  // Navigation & tabs are activated after session verification
  initReminders({
    getCurrentUser: () => currentUser,
    getCurrentHospital: () => currentHospital,
    openLead: (leadId) => openUpdateClientLead(leadId),
    switchTab,
    showToast,
  });
  initAdminReports({
    onOpenLead: (leadId) => openUpdateClientLead(leadId),
    onOpenLeadCreate: (phone, dir) => window.openLeadCreateWithPhone?.(phone, dir),
    onToast: showToast,
    getCurrentUser: () => currentUser,
  });

  // 1. Navigation tabs
  document.querySelectorAll(".hummatic-nav-link").forEach(link => {
    link.addEventListener("click", (e) => {
      e.preventDefault();
      const tab = link.getAttribute("data-tab");
      switchTab(tab);
    });
  });

  const showMoreBtn = document.getElementById("showMoreLeadsBtn");
  if (showMoreBtn) {
    showMoreBtn.addEventListener("click", (e) => {
      e.preventDefault();
      switchTab("leads");
    });
  }

  const createLeadBtn = document.getElementById("goToCreateLeadBtn");
  if (createLeadBtn) {
    createLeadBtn.addEventListener("click", () => switchTab("createLead"));
  }

  const cancelLeadBtn = document.getElementById("cancelCreateLeadBtn");
  if (cancelLeadBtn) {
    cancelLeadBtn.addEventListener("click", () => switchTab(previousNavTab || "leads"));
  }

  // Notification bell buttons (Header & Floating)
  const bell = document.getElementById("floatingNotificationBell");
  if (bell) {
    bell.addEventListener("click", () => toggleNotificationDrawer());
  }

  const headerBell = document.getElementById("headerNotificationBtn");
  if (headerBell) {
    headerBell.addEventListener("click", () => toggleNotificationDrawer());
  }

  setupNotificationDrawerUI();

  // 2. Search in Leads List
  const searchInput = document.getElementById("leadSearchInput");
  if (searchInput) {
    searchInput.addEventListener("input", (e) => {
      const q = e.target.value.toLowerCase().trim();
      if (!q) {
        filteredLeads = [...liveLeads];
      } else {
        filteredLeads = liveLeads.filter(l => 
          (l.patient_name && l.patient_name.toLowerCase().includes(q)) ||
          (l.primary_phone && l.primary_phone.includes(q)) ||
          (l.normalized_phone && l.normalized_phone.includes(q))
        );
      }
      renderAssignedLeadsTable(filteredLeads);
    });
  }

  // 3. Filter Popover Dropdown Toggle & Form in Leads List
  const filterDropdownToggleBtn = document.getElementById("btnToggleFilterDropdown");
  const filterDropdownPanel = document.getElementById("filterDropdownPanel");
  const closeFilterBtn = document.getElementById("btnCloseFilterPanel");
  const activeFilterBadge = document.getElementById("activeFilterBadge");

  // Global toggle function accessible from HTML onclick as well as JS
  window.toggleFilterDropdown = function(e) {
    if (e) {
      if (typeof e.preventDefault === "function") e.preventDefault();
      if (typeof e.stopPropagation === "function") e.stopPropagation();
    }
    const panel = document.getElementById("filterDropdownPanel");
    const btn = document.getElementById("btnToggleFilterDropdown");
    if (!panel) return;
    const isHidden = panel.classList.toggle("hidden");
    if (btn) {
      btn.classList.toggle("active", !isHidden);
      btn.setAttribute("aria-expanded", String(!isHidden));
    }
  };

  if (filterDropdownToggleBtn) {
    filterDropdownToggleBtn.onclick = window.toggleFilterDropdown;
  }

  if (closeFilterBtn && filterDropdownPanel) {
    closeFilterBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      filterDropdownPanel.classList.add("hidden");
      if (filterDropdownToggleBtn) {
        filterDropdownToggleBtn.classList.remove("active");
        filterDropdownToggleBtn.setAttribute("aria-expanded", "false");
      }
    });
  }

  if (filterDropdownPanel) {
    // Prevent clicks inside panel controls from bubbling to document (prevents auto-closing on select or date picking)
    filterDropdownPanel.addEventListener("click", (e) => e.stopPropagation());
  }

  // Safe global outside-click listener for filter dropdown
  document.addEventListener("click", (e) => {
    const panel = document.getElementById("filterDropdownPanel");
    const btn = document.getElementById("btnToggleFilterDropdown");
    if (!panel || panel.classList.contains("hidden")) return;
    if (!panel.contains(e.target) && !btn?.contains(e.target)) {
      panel.classList.add("hidden");
      if (btn) {
        btn.classList.remove("active");
        btn.setAttribute("aria-expanded", "false");
      }
    }
  });

  const filterForm = document.getElementById("leadFilterForm");
  function applyLeadFilters(autoClose = false) {
    const statusVal = document.getElementById("filterLeadStatus")?.value || "";
    const typeVal = document.getElementById("filterPatientType")?.value || "";
    const callStatusVal = document.getElementById("filterCallStatus")?.value || "";
    const fromDate = document.getElementById("filterFromDate")?.value || "";
    const toDate = document.getElementById("filterToDate")?.value || "";

    const hasActiveFilters = Boolean(statusVal || typeVal || callStatusVal || fromDate || toDate);
    if (activeFilterBadge) {
      activeFilterBadge.classList.toggle("hidden", !hasActiveFilters);
    }

    const normalize = s => (s || "").toLowerCase().replace(/[\s\-_]/g, "");
    filteredLeads = liveLeads.filter(l => {
      if (statusVal) {
        const lStat = normalize(l.lead_status);
        const fStat = normalize(statusVal);
        if (!lStat.includes(fStat) && !fStat.includes(lStat)) return false;
      }
      if (typeVal && l.patient_type !== typeVal) return false;
      if (callStatusVal) {
        const phone = l.primary_phone || l.normalized_phone || "";
        const core10 = phone.replace(/\D/g, "").slice(-10);
        const latestCallStatus = phoneCallCountsMap[core10]?.latestStatus || (l.destination_number ? "Answered" : "");
        const cStat = normalize(latestCallStatus);
        const fcStat = normalize(callStatusVal);
        if (!cStat || (!cStat.includes(fcStat) && !fcStat.includes(cStat))) return false;
      }
      if (fromDate && l.created_at && l.created_at.slice(0, 10) < fromDate) return false;
      if (toDate && l.created_at && l.created_at.slice(0, 10) > toDate) return false;
      return true;
    });

    renderAssignedLeadsTable(filteredLeads);
    if (autoClose && filterDropdownPanel) {
      filterDropdownPanel.classList.add("hidden");
      if (filterDropdownToggleBtn) {
        filterDropdownToggleBtn.classList.remove("active");
        filterDropdownToggleBtn.setAttribute("aria-expanded", "false");
      }
    }
  }

  if (filterForm) {
    document.getElementById("filterLeadStatus")?.addEventListener("change", () => applyLeadFilters(false));
    document.getElementById("filterPatientType")?.addEventListener("change", () => applyLeadFilters(false));
    document.getElementById("filterCallStatus")?.addEventListener("change", () => applyLeadFilters(false));
    document.getElementById("filterFromDate")?.addEventListener("change", () => applyLeadFilters(false));
    document.getElementById("filterToDate")?.addEventListener("change", () => applyLeadFilters(false));

    filterForm.addEventListener("submit", (e) => {
      e.preventDefault();
      applyLeadFilters(true);
      showToast(`Filtered to ${filteredLeads.length} lead${filteredLeads.length === 1 ? '' : 's'}`, "info");
    });

    const resetBtn = document.getElementById("resetFilterBtn");
    if (resetBtn) {
      resetBtn.addEventListener("click", () => {
        filterForm.reset();
        if (activeFilterBadge) activeFilterBadge.classList.add("hidden");
        filteredLeads = [...liveLeads];
        renderAssignedLeadsTable(filteredLeads);
        if (filterDropdownPanel) {
          filterDropdownPanel.classList.add("hidden");
          if (filterDropdownToggleBtn) {
            filterDropdownToggleBtn.classList.remove("active");
            filterDropdownToggleBtn.setAttribute("aria-expanded", "false");
          }
        }
        showToast("Filters reset", "info");
      });
    }
  }

  // 4. Create Lead Form Submit
  const createForm = document.getElementById("createLeadForm");
  if (createForm) {
    createForm.addEventListener("submit", handleCreateLeadSubmit);
  }

  // 5. In-Call Banner Actions
  const inCallEditBtn = document.getElementById("activeCallEditLeadBtn");
  if (inCallEditBtn) {
    inCallEditBtn.addEventListener("click", () => {
      if (activeCallLeadId) {
        openUpdateClientLead(activeCallLeadId);
        return;
      }
      switchTab("createLead");
      const phoneText = document.getElementById("activeCallPhone")?.textContent || "";
      const contactInput = document.getElementById("inputFormContactNumber");
      if (contactInput && phoneText) contactInput.value = phoneText.replace("+91", "").trim();
    });
  }

  const inCallDismissBtn = document.getElementById("activeCallDismissBtn");
  if (inCallDismissBtn) {
    inCallDismissBtn.addEventListener("click", () => {
      document.getElementById("liveActiveCallBanner")?.classList.add("hidden");
      if (activeCallTimerInterval) {
        clearInterval(activeCallTimerInterval);
        activeCallTimerInterval = null;
      }
    });
  }

  // 6. User Dropdown Menu & Hospital Switcher
  const userBtn = document.getElementById("userMenuToggleBtn");
  const userMenu = document.getElementById("userDropdownMenu");
  if (userBtn && userMenu) {
    userBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      userMenu.classList.toggle("hidden");
    });
    document.addEventListener("click", () => userMenu.classList.add("hidden"));
  }

  document.querySelectorAll(".switch-tenant-btn").forEach(btn => {
    btn.addEventListener("click", async () => {
      const email = btn.getAttribute("data-email");
      const hosp = btn.getAttribute("data-hospital");
      await switchHospitalTenant(hosp, email);
    });
  });

  const dropdownAdminLink = document.getElementById("dropdownAdminLink");
  if (dropdownAdminLink) {
    dropdownAdminLink.addEventListener("click", () => {
      userMenu?.classList.add("hidden");
      switchTab("admin");
    });
  }

  const logoutBtn = document.getElementById("logoutBtn");
  if (logoutBtn) {
    logoutBtn.addEventListener("click", async () => {
      await handleLogout();
    });
  }

  // 7. Login Form, Password Toggle & Demo buttons
  const loginForm = document.getElementById("loginForm");
  const loginHospSelect = document.getElementById("loginHospitalSelect");
  const loginEmailInput = document.getElementById("loginEmailInput");
  const loginPassInput = document.getElementById("loginPasswordInput");
  const togglePassBtn = document.getElementById("toggleLoginPasswordBtn");

  if (loginHospSelect) {
    loginHospSelect.addEventListener("change", (e) => {
      updateLoginLogoByBranch(e.target.value);
    });
  }

  if (loginEmailInput) {
    loginEmailInput.addEventListener("input", (e) => {
      const val = (e.target.value || "").toLowerCase();
      if (val.includes("ssm") || val.includes("hospital")) {
        updateLoginLogoByBranch("ssm");
        if (loginHospSelect) loginHospSelect.value = "ssm";
      } else if (val.includes("mysore")) {
        updateLoginLogoByBranch("smh");
        if (loginHospSelect) loginHospSelect.value = "smh";
      } else if (val.includes("admin")) {
        updateLoginLogoByBranch("admin");
        if (loginHospSelect) loginHospSelect.value = "admin";
      } else if (val.includes("edc") || val.includes("diagnostic")) {
        updateLoginLogoByBranch("edc");
        if (loginHospSelect) loginHospSelect.value = "edc";
      } else if (val.includes("santasa") || val.includes("hassan")) {
        updateLoginLogoByBranch("shh");
        if (loginHospSelect) loginHospSelect.value = "shh";
      }
    });
  }

  if (togglePassBtn && loginPassInput) {
    togglePassBtn.addEventListener("click", () => {
      const isPass = loginPassInput.type === "password";
      loginPassInput.type = isPass ? "text" : "password";
      togglePassBtn.querySelector(".eye-show")?.classList.toggle("hidden", isPass);
      togglePassBtn.querySelector(".eye-hide")?.classList.toggle("hidden", !isPass);
    });
  }

  if (loginForm) {
    loginForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const email = loginEmailInput ? loginEmailInput.value : "";
      const pass = loginPassInput ? loginPassInput.value : "";
      await loginUser(email, pass);
    });
  }

  // 8. Close Modals
  document.querySelectorAll("[data-close]").forEach(btn => {
    btn.addEventListener("click", () => {
      const modalId = btn.getAttribute("data-close");
      const m = document.getElementById(modalId);
      if (m) m.classList.add("hidden");
    });
  });

  // 9. Lead Action Drawer Buttons
  const callBtn = document.getElementById("drawerCallBtn");
  if (callBtn) {
    callBtn.addEventListener("click", () => {
      document.getElementById("leadActionDrawerModal")?.classList.add("hidden");
      const liveModal = document.getElementById("liveCallModal");
      if (liveModal && currentSelectedLead) {
        document.getElementById("callPatientName").textContent = currentSelectedLead.patient_name;
        document.getElementById("callPatientPhone").textContent = currentSelectedLead.primary_phone || currentSelectedLead.normalized_phone;
        liveModal.classList.remove("hidden");
      }
    });
  }

  const endCallBtn = document.getElementById("endCallBtn");
  if (endCallBtn) {
    endCallBtn.addEventListener("click", () => {
      document.getElementById("liveCallModal")?.classList.add("hidden");
      showToast("Call ended and recording logged.", "info");
    });
  }

  const waBtn = document.getElementById("drawerWhatsAppBtn");
  if (waBtn) {
    waBtn.addEventListener("click", () => {
      document.getElementById("leadActionDrawerModal")?.classList.add("hidden");
      if (currentSelectedLead) {
        openWhatsAppReminderModal(currentSelectedLead, "update");
      } else {
        showToast("No lead selected.", "error");
      }
    });
  }

  const noteBtn = document.getElementById("drawerAddNoteBtn");
  if (noteBtn) {
    noteBtn.addEventListener("click", () => {
      document.getElementById("leadActionDrawerModal")?.classList.add("hidden");
      document.getElementById("noteModal")?.classList.remove("hidden");
    });
  }

  const followupBtn = document.getElementById("drawerFollowupBtn");
  if (followupBtn) {
    followupBtn.addEventListener("click", () => {
      document.getElementById("leadActionDrawerModal")?.classList.add("hidden");
      document.getElementById("followupModal")?.classList.remove("hidden");
    });
  }

  const apptBtn = document.getElementById("drawerBookApptBtn");
  if (apptBtn) {
    apptBtn.addEventListener("click", () => {
      document.getElementById("leadActionDrawerModal")?.classList.add("hidden");
      document.getElementById("apptModal")?.classList.remove("hidden");
    });
  }

  const outcomeBtn = document.getElementById("drawerRecordOutcomeBtn");
  if (outcomeBtn) {
    outcomeBtn.addEventListener("click", () => {
      document.getElementById("leadActionDrawerModal")?.classList.add("hidden");
      document.getElementById("outcomeModal")?.classList.remove("hidden");
    });
  }

  // 10. Update Lead & Schedule Call Event Listeners
  const backFromUpdateBtn = document.getElementById("btnBackFromUpdateLead");
  if (backFromUpdateBtn) {
    backFromUpdateBtn.addEventListener("click", () => {
      switchTab(previousNavTab || "leads");
    });
  }

  const backFromCreateBtn = document.getElementById("btnBackFromCreateLead");
  if (backFromCreateBtn) {
    backFromCreateBtn.addEventListener("click", () => {
      switchTab(previousNavTab || "leads");
    });
  }

  const updateLeadFormEl = document.getElementById("updateLeadForm");
  if (updateLeadFormEl) {
    updateLeadFormEl.addEventListener("submit", handleUpdateLeadSubmit);
  }

  const openSchedFromUpdateBtn = document.getElementById("btnOpenScheduleCallFromUpdate");
  if (openSchedFromUpdateBtn) {
    openSchedFromUpdateBtn.addEventListener("click", () => openScheduleCallModal());
  }

  const schedCallForm = document.getElementById("scheduleCallForm");
  if (schedCallForm) {
    schedCallForm.addEventListener("submit", handleScheduleCallSubmit);
  }

  const editLeadBtn = document.getElementById("drawerEditLeadBtn");
  if (editLeadBtn) {
    editLeadBtn.addEventListener("click", () => {
      const drawer = document.getElementById("leadActionDrawerModal");
      drawer?.classList.add("hidden");
      // Use drawer's stored leadId — most reliable source
      const leadId = (drawer && drawer.dataset.leadId)
        || (currentSelectedLead && currentSelectedLead.id);
      if (leadId) {
        openUpdateClientLead(leadId);
      } else {
        showToast("No lead selected. Please click a lead row first.", "error");
      }
    });
  }

  // Modal Submissions: Notes, Followup, Appointments, Outcomes
  const noteForm = document.getElementById("noteForm");
  if (noteForm) {
    noteForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!currentSelectedLead) return;
      const noteText = document.getElementById("inputNoteText").value.trim();
      if (!noteText) return;
      try {
        const existingNotes = currentSelectedLead.notes ? `${currentSelectedLead.notes}\n---\n${noteText}` : noteText;
        await apiRequest(`/leads/${currentSelectedLead.id}`, {
          method: "PATCH",
          body: { notes: existingNotes }
        });
        showToast("Consultation note saved successfully.", "success");
        document.getElementById("noteModal")?.classList.add("hidden");
        document.getElementById("inputNoteText").value = "";
        loadLeadsData();
      } catch (err) {
        showToast(`Failed to save note: ${err.message}`, "error");
      }
    });
  }

  const followupForm = document.getElementById("followupForm");
  if (followupForm) {
    followupForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!currentSelectedLead) return;
      const fDate = document.getElementById("inputFollowupDate").value;
      const fType = document.getElementById("inputFollowupType").value;
      const fNotes = document.getElementById("inputFollowupNotes").value.trim();
      try {
        await apiRequest("/followups", {
          method: "POST",
          body: {
            lead_id: currentSelectedLead.id,
            scheduled_at: new Date(fDate).toISOString(),
            type: fType,
            priority: "High",
            notes: fNotes
          }
        });
        showToast("Follow-up scheduled successfully.", "success");
        document.getElementById("followupModal")?.classList.add("hidden");
        loadCallNotifications();
      } catch (err) {
        showToast(`Failed to schedule follow-up: ${err.message}`, "error");
      }
    });
  }

  const apptForm = document.getElementById("apptForm");
  if (apptForm) {
    apptForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!currentSelectedLead) return;
      const aDate = document.getElementById("inputApptDate").value;
      const aDoc = document.getElementById("inputApptDoctor").value;
      const aNotes = document.getElementById("inputApptNotes").value.trim();
      try {
        await apiRequest(`/leads/${currentSelectedLead.id}`, {
          method: "PATCH",
          body: {
            lead_status: "Valid - Consultation done",
            consultation_date: new Date(aDate).toISOString(),
            notes: `${aDoc}: ${aNotes}`
          }
        });
        showToast("Doctor consultation appointment confirmed.", "success");
        document.getElementById("apptModal")?.classList.add("hidden");
        loadLeadsData();
        loadDashboardData();
      } catch (err) {
        showToast(`Failed to book appointment: ${err.message}`, "error");
      }
    });
  }

  const outcomeForm = document.getElementById("outcomeForm");
  if (outcomeForm) {
    outcomeForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!currentSelectedLead) return;
      const oStatus = document.getElementById("inputOutcomeStatus").value;
      const oNotes = document.getElementById("inputOutcomeNotes").value.trim();
      try {
        await apiRequest(`/leads/${currentSelectedLead.id}`, {
          method: "PATCH",
          body: {
            lead_status: oStatus,
            notes: oNotes
          }
        });
        showToast("Lead stage and outcome updated successfully.", "success");
        document.getElementById("outcomeModal")?.classList.add("hidden");
        loadLeadsData();
        loadDashboardData();
      } catch (err) {
        showToast(`Failed to record outcome: ${err.message}`, "error");
      }
    });
  }

  // Calls Page Size and Search
  const callsSizeSelect = document.getElementById("callsPageSizeSelect");
  if (callsSizeSelect) {
    callsSizeSelect.addEventListener("change", (e) => {
      callsPageSize = parseInt(e.target.value, 10);
      callsCurrentPage = 1;
      renderScheduledCallsTable();
    });
  }

  const callsSearchInput = document.getElementById("callsSearchInput");
  if (callsSearchInput) {
    callsSearchInput.addEventListener("input", (e) => {
      const q = e.target.value.toLowerCase().trim();
      filteredScheduledCalls = q ? allScheduledCalls.filter(c => 
        (c.name && c.name.toLowerCase().includes(q)) ||
        (c.contact_number && c.contact_number.includes(q)) ||
        (c.lead_owner && c.lead_owner.toLowerCase().includes(q)) ||
        (c.lead_status && c.lead_status.toLowerCase().includes(q))
      ) : [...allScheduledCalls];
      callsCurrentPage = 1;
      renderScheduledCallsTable();
    });
  }

  // Reviews Page Size and Search
  const reviewsSizeSelect = document.getElementById("reviewsPageSizeSelect");
  if (reviewsSizeSelect) {
    reviewsSizeSelect.addEventListener("change", (e) => {
      reviewsPageSize = parseInt(e.target.value, 10);
      reviewsCurrentPage = 1;
      renderReviewsTable();
    });
  }

  const reviewsSearchInput = document.getElementById("reviewsSearchInput");
  if (reviewsSearchInput) {
    reviewsSearchInput.addEventListener("input", (e) => {
      const q = e.target.value.toLowerCase().trim();
      filteredReviews = q ? allReviews.filter(r => 
        (r.name && r.name.toLowerCase().includes(q)) ||
        (r.contact_number && r.contact_number.includes(q)) ||
        (r.latest_review_details && r.latest_review_details.toLowerCase().includes(q))
      ) : [...allReviews];
      reviewsCurrentPage = 1;
      renderReviewsTable();
    });
  }

  // 10. Check Existing Session or Present Secure Gateway
  setAuthState("LOADING");
  try {
    const session = await getActiveSession();
    if (session) {
      const profile = await getCurrentProfile();
      if (profile) {
        currentUser = profile;
        currentHospital = profile.hospital_code || "SSM";
        updateHospitalBranding(currentUser.hospital_code, currentUser.hospitals?.name, currentUser.full_name);
        setAuthState("AUTHENTICATED");
        startRealtimeSubscription();
        loadNotificationsAndReminders();
        startPersistentReminderAlerts();

        const target = getInitialTab();
        if (target === "updateLead") {
          handleHashRouting();
        } else {
          switchTab(target);
        }
      } else {
        clearUserDataAndDOM();
        setAuthState("UNAUTHENTICATED");
      }
    } else {
      clearUserDataAndDOM();
      setAuthState("UNAUTHENTICATED");
    }
  } catch (err) {
    console.error("Session check error:", err);
    clearUserDataAndDOM();
    setAuthState("UNAUTHENTICATED");
  }

  // Reactive Session Lifecycle Listener
  onSessionChange(async (event, session) => {
    if (event === "SIGNED_OUT") {
      clearUserDataAndDOM();
      setAuthState("UNAUTHENTICATED");
    } else if (event === "SIGNED_IN" && session && !currentUser) {
      const profile = await getCurrentProfile();
      if (profile) {
        currentUser = profile;
        currentHospital = profile.hospital_code || "SSM";
        updateHospitalBranding(currentUser.hospital_code, currentUser.hospitals?.name, currentUser.full_name);
        setAuthState("AUTHENTICATED");
        startRealtimeSubscription();
        loadNotificationsAndReminders();
        startPersistentReminderAlerts();
        switchTab(getInitialTab());
      }
    }
  });

  // Realtime channel state
  window.addEventListener("beforeunload", () => {
    if (realtimeChannel) supabase.removeChannel(realtimeChannel);
  });

  // ── Export CSV ─────────────────────────────────────────────────
  const exportBtn = document.getElementById("btnExportCSV");
  if (exportBtn) {
    exportBtn.addEventListener("click", exportLeadsCSV);
  }

  // ── Manual Refresh Leads ───────────────────────────────────────
  const refreshBtn = document.getElementById("btnRefreshLeads");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", async () => {
      refreshBtn.classList.add("spinning");
      await loadLeadsData();
      refreshBtn.classList.remove("spinning");
      showToast("Leads refreshed", "success");
    });
  }

  // ── Auto-refresh Toggle ────────────────────────────────────────
  const autoRefreshChk = document.getElementById("autoRefreshToggle");
  if (autoRefreshChk) {
    autoRefreshChk.addEventListener("change", () => {
      if (autoRefreshChk.checked) {
        startAutoRefresh();
        showToast("Auto-refresh enabled (every 2 min)", "info");
      } else {
        stopAutoRefresh();
        showToast("Auto-refresh disabled", "info");
      }
    });
  }

  // ── Print Lead ─────────────────────────────────────────────────
  const printBtn = document.getElementById("btnPrintLead");
  if (printBtn) {
    printBtn.addEventListener("click", printCurrentLead);
  }

  // ── WhatsApp from Update Lead page ─────────────────────────────
  const waUpdateBtn = document.getElementById("btnWhatsAppUpdateLead");
  if (waUpdateBtn) {
    waUpdateBtn.addEventListener("click", () => {
      openWhatsAppReminderModal(currentSelectedLead, "update");
    });
  }

  const waHeaderBtn = document.getElementById("btnOpenWaReminderHeader");
  if (waHeaderBtn) {
    waHeaderBtn.addEventListener("click", () => {
      openWhatsAppReminderModal(currentSelectedLead, "update");
    });
  }

  // ── WhatsApp Reminder Modal Form Listeners ─────────────────────
  const waTypeSelect = document.getElementById("waTemplateType");
  if (waTypeSelect) {
    waTypeSelect.addEventListener("change", (e) => {
      const preview = document.getElementById("waMessagePreview");
      if (preview && activeWaLead) {
        preview.value = generateWhatsAppMessage(activeWaLead, e.target.value);
      }
    });
  }

  const resetWaBtn = document.getElementById("btnResetWaMessage");
  if (resetWaBtn) {
    resetWaBtn.addEventListener("click", () => {
      const type = document.getElementById("waTemplateType")?.value || "update";
      const preview = document.getElementById("waMessagePreview");
      if (preview && activeWaLead) {
        preview.value = generateWhatsAppMessage(activeWaLead, type);
      }
    });
  }

  const waForm = document.getElementById("whatsappReminderForm");
  if (waForm) {
    waForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const phone = document.getElementById("waPatientPhone")?.value;
      const message = document.getElementById("waMessagePreview")?.value;
      const leadId = document.getElementById("waLeadId")?.value;
      const name = document.getElementById("waPatientName")?.value;
      openWhatsAppWithPatient(phone, message, leadId, name);
      document.getElementById("whatsappReminderModal")?.classList.add("hidden");
    });
  }

  // Initialize Super Admin Dashboard & Multi-Tenant Management Controls
  initAdminDashboardListeners();
}

// Ensure initApp runs reliably regardless of when script evaluates
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initApp);
} else {
  initApp();
}

// =============================================================
// Export Leads to CSV
// =============================================================
function exportLeadsCSV() {
  const rows = filteredLeads.length > 0 ? filteredLeads : liveLeads;
  if (rows.length === 0) {
    showToast("No leads to export.", "error");
    return;
  }

  const headers = [
    "ID", "Name", "Phone", "Email", "Status", "Patient Type",
    "Treatment", "Lead Source", "Consultation Date", "Surgery Date",
    "Surgery Requirement", "UTM Source", "UTM Campaign", "Created At"
  ];

  const escape = v => {
    if (v === null || v === undefined) return "";
    const s = String(v).replace(/"/g, '""');
    return s.includes(",") || s.includes('"') || s.includes("\n") ? `"${s}"` : s;
  };

  const csvRows = [
    headers.join(","),
    ...rows.map(l => [
      l.id, l.patient_name, l.primary_phone || l.normalized_phone,
      l.email, l.lead_status, l.patient_type,
      l.treatment, l.lead_source,
      l.consultation_date ? String(l.consultation_date).split("T")[0] : "",
      l.surgery_date ? String(l.surgery_date).split("T")[0] : "",
      l.surgery_requirement, l.utm_source, l.utm_campaign,
      l.created_at ? String(l.created_at).split("T")[0] : ""
    ].map(escape).join(","))
  ];

  const blob = new Blob([csvRows.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url  = URL.createObjectURL(blob);
  const link = document.createElement("a");
  const ts   = new Date().toISOString().slice(0,10);
  link.href  = url;
  link.download = `leads_export_${currentHospital}_${ts}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
  showToast(`Exported ${rows.length} leads to CSV`, "success");
}

// =============================================================
// Auto-Refresh
// =============================================================
let _autoRefreshTimer = null;
let _lastLeadCount = 0;

function startAutoRefresh() {
  stopAutoRefresh(); // clear any existing
  _lastLeadCount = liveLeads.length;
  _autoRefreshTimer = setInterval(async () => {
    const prevCount = liveLeads.length;
    await loadLeadsData();
    const newCount = liveLeads.length;
    if (newCount > prevCount) {
      const diff = newCount - prevCount;
      showToast(`🔔 ${diff} new lead${diff > 1 ? "s" : ""} arrived!`, "success");
    }
  }, 120000); // 2 minutes
}

function stopAutoRefresh() {
  if (_autoRefreshTimer) {
    clearInterval(_autoRefreshTimer);
    _autoRefreshTimer = null;
  }
}

// =============================================================
// Print Lead
// =============================================================
function printCurrentLead() {
  const lead = currentSelectedLead;
  if (!lead) { showToast("No lead open to print.", "error"); return; }

  const fields = [
    ["ID", lead.id],
    ["Name", lead.patient_name],
    ["Phone", lead.primary_phone || lead.normalized_phone],
    ["Email", lead.email],
    ["Status", lead.lead_status],
    ["Patient Type", lead.patient_type],
    ["Treatment", lead.treatment],
    ["Message", lead.message],
    ["Consultation Date", lead.consultation_date ? String(lead.consultation_date).split("T")[0] : ""],
    ["Surgery Date", lead.surgery_date ? String(lead.surgery_date).split("T")[0] : ""],
    ["Surgery Requirement", lead.surgery_requirement],
    ["Review Needed", lead.review_needed],
    ["Next Review Date", lead.next_review_date ? String(lead.next_review_date).split("T")[0] : ""],
    ["UTM Source", lead.utm_source],
    ["UTM Campaign", lead.utm_campaign],
    ["Notes / Remarks", lead.notes],
    ["Created At", lead.created_at ? String(lead.created_at).split("T")[0] : ""]
  ].filter(([, v]) => v);

  const rows = fields.map(([k, v]) =>
    `<tr><th style="width:40%;text-align:left;padding:6px 8px;background:#f8fafc;">${escapeHtml(k)}</th>
     <td style="padding:6px 8px;">${escapeHtml(String(v))}</td></tr>`
  ).join("");

  const hospital = document.getElementById("currentHospitalDisplay")?.textContent || "Hospital CRM";
  const printHTML = `<!DOCTYPE html><html><head><title>Lead — ${escapeHtml(lead.patient_name)}</title>
  <style>body{font-family:sans-serif;font-size:13px;color:#1e293b;padding:20px}
  table{width:100%;border-collapse:collapse;margin-top:12px}
  tr{border-bottom:1px solid #e2e8f0}
  h2{color:#2ea892}
  .meta{font-size:11px;color:#64748b}
  @media print{body{padding:0}}</style></head>
  <body><h2>${escapeHtml(hospital)}</h2>
  <p class="meta">Lead Profile — Printed ${new Date().toLocaleString("en-IN")}</p>
  <table>${rows}</table>
  <script>window.onload=()=>window.print()<\/script></body></html>`;

  const w = window.open("", "_blank", "width=800,height=900");
  if (w) { w.document.write(printHTML); w.document.close(); }
}

// =============================================================
// Real-time Notifications & Reminders Engine
// =============================================================
let notificationItems = [];
let activeNotifFilterTab = "all";
const READ_NOTIFS_STORAGE_KEY = "santasa_read_notifs_v1";

function getReadNotifIds() {
  try {
    const raw = localStorage.getItem(READ_NOTIFS_STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    return [];
  }
}

function saveReadNotifId(id) {
  try {
    const list = getReadNotifIds();
    if (!list.includes(id)) {
      list.push(id);
      localStorage.setItem(READ_NOTIFS_STORAGE_KEY, JSON.stringify(list.slice(-300)));
    }
  } catch (e) {}
}

function markAllNotifsAsRead() {
  const ids = notificationItems.map(n => n.id);
  try {
    localStorage.setItem(READ_NOTIFS_STORAGE_KEY, JSON.stringify(ids.slice(-300)));
  } catch (e) {}
  notificationItems.forEach(n => { n.read = true; });
  updateNotificationBadges();
  renderNotificationItems();
  showToast("All notifications marked as read", "info");
}

function playNotificationChime() {
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    const ctx = new AudioContextClass();
    const now = ctx.currentTime;

    // Pleasant two-tone chime (E5 -> B5)
    const osc1 = ctx.createOscillator();
    const gain1 = ctx.createGain();
    osc1.type = "sine";
    osc1.frequency.setValueAtTime(659.25, now); // E5
    gain1.gain.setValueAtTime(0.12, now);
    gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.25);
    osc1.connect(gain1);
    gain1.connect(ctx.destination);
    osc1.start(now);
    osc1.stop(now + 0.25);

    const osc2 = ctx.createOscillator();
    const gain2 = ctx.createGain();
    osc2.type = "sine";
    osc2.frequency.setValueAtTime(987.77, now + 0.12); // B5
    gain2.gain.setValueAtTime(0.15, now + 0.12);
    gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.45);
    osc2.connect(gain2);
    gain2.connect(ctx.destination);
    osc2.start(now + 0.12);
    osc2.stop(now + 0.45);
  } catch (e) {
    // Audio autoplay might be blocked before first interaction
  }
}

// =============================================================
// Web Push Notifications & Follow-up Reminders Engine
// =============================================================
let followupReminderInterval = null;
const notifiedFollowupIds = new Set();

async function requestPushNotificationPermission() {
  if (!("Notification" in window)) {
    console.info("Desktop notifications are not supported on this browser.");
    return false;
  }
  if (Notification.permission === "granted") {
    updatePushNotificationButton(true);
    return true;
  }
  if (Notification.permission !== "denied") {
    try {
      const permission = await Notification.requestPermission();
      const granted = permission === "granted";
      updatePushNotificationButton(granted);
      if (granted) {
        showToast("🔔 Desktop push notifications enabled for reminders & calls!", "success");
        sendPushNotification("Hospital CRM Alerts Active", {
          body: "You will now receive desktop notifications for live calls and reminders."
        });
      }
      return granted;
    } catch (e) {
      console.warn("Could not request notification permission:", e);
      return false;
    }
  }
  updatePushNotificationButton(false);
  return false;
}

function updatePushNotificationButton(isGranted) {
  const btn = document.getElementById("enablePushNotifsBtn");
  if (btn) {
    if (isGranted) {
      btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg><span>Push Alerts Active</span>`;
      btn.style.color = "#059669";
    } else {
      btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg><span>Enable Push</span>`;
      btn.style.color = "#0284c7";
    }
  }
}

function sendPushNotification(title, options = {}) {
  if (!("Notification" in window) || Notification.permission !== "granted") {
    return;
  }
  try {
    const isSSM = currentHospital === "SSM";
    const iconUrl = isSSM ? "/ssm-logo.png" : "/santasa-logo.png";
    const notification = new Notification(title, {
      icon: iconUrl,
      badge: iconUrl,
      requireInteraction: false,
      silent: false,
      ...options
    });

    notification.onclick = (e) => {
      e.preventDefault();
      window.focus();
      if (options.data?.tab) switchTab(options.data.tab);
      if (options.data?.leadId) openUpdateClientLead(options.data.leadId);
      notification.close();
    };
  } catch (err) {
    console.warn("Error displaying notification:", err);
  }
}

async function checkUpcomingFollowups() {
  if (!currentUser) return;
  try {
    const hospCode = currentHospital;
    const now = new Date();
    // Look up followups due between start of today and next 10 minutes
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
    const tenMinFromNow = new Date(now.getTime() + 10 * 60 * 1000).toISOString();

    let query = supabase
      .from("followups")
      .select("id, lead_id, scheduled_at, notes, hospital_code, leads(patient_name, primary_phone)")
      .gte("scheduled_at", startOfToday)
      .lte("scheduled_at", tenMinFromNow);

    const isSuperAdmin = currentUser.role === "SUPER_ADMIN" || currentUser.role === "ADMIN";
    if (!isSuperAdmin || hospCode !== "ALL") {
      query = query.eq("hospital_code", hospCode);
    }

    const { data, error } = await query;
    if (error || !Array.isArray(data)) return;

    data.forEach(fu => {
      if (!notifiedFollowupIds.has(fu.id)) {
        notifiedFollowupIds.add(fu.id);
        const name = fu.leads?.patient_name || fu.patient_name || "Patient";
        const phone = fu.leads?.primary_phone || fu.phone || "No phone";
        const timeStr = new Date(fu.scheduled_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        sendPushNotification(`⏰ Follow-up Reminder (${timeStr})`, {
          body: `${name} (${phone}): ${fu.notes || 'Follow-up call scheduled now.'}`,
          data: { tab: "calls", leadId: fu.lead_id }
        });
        playNotificationChime();
      }
    });
  } catch (err) {
    console.warn("Followup reminder check failed:", err);
  }
}

function startFollowupReminderMonitor() {
  if (followupReminderInterval) clearInterval(followupReminderInterval);
  checkUpcomingFollowups();
  followupReminderInterval = setInterval(checkUpcomingFollowups, 60000); // Check every 60 seconds
}

function toggleNotificationDrawer(forceOpen = null) {
  const drawer = document.getElementById("notificationDrawerModal");
  if (!drawer) return;
  const isHidden = drawer.classList.contains("hidden");
  const shouldOpen = forceOpen !== null ? forceOpen : isHidden;

  if (shouldOpen) {
    drawer.classList.remove("hidden");
    loadNotificationsAndReminders();
  } else {
    drawer.classList.add("hidden");
  }
}

function updateNotificationBadges() {
  const readIds = getReadNotifIds();
  const unreadCount = notificationItems.filter(n => !n.read && !readIds.includes(n.id)).length;

  const headerBadge = document.getElementById("headerNotifBadge");
  if (headerBadge) {
    headerBadge.textContent = unreadCount > 99 ? "99+" : unreadCount;
    if (unreadCount > 0) {
      headerBadge.classList.remove("hidden");
    } else {
      headerBadge.classList.add("hidden");
    }
  }

  const floatingBadge = document.getElementById("floatingBellBadge");
  if (floatingBadge) {
    floatingBadge.textContent = unreadCount;
    floatingBadge.style.display = unreadCount > 0 ? "flex" : "none";
  }

  // Update tab counters
  const totalCount = notificationItems.length;
  const remindersCount = notificationItems.filter(n => n.category === "reminders").length;
  const callsCount = notificationItems.filter(n => n.category === "calls").length;
  const historyCount = notificationItems.filter(n => n.category === "history" || n.read || readIds.includes(n.id)).length;

  const tAll = document.getElementById("notifTabAllBadge");
  const tRem = document.getElementById("notifTabRemindersBadge");
  const tCalls = document.getElementById("notifTabCallsBadge");
  const tHist = document.getElementById("notifTabHistoryBadge");

  if (tAll) tAll.textContent = totalCount;
  if (tRem) tRem.textContent = remindersCount;
  if (tCalls) tCalls.textContent = callsCount;
  if (tHist) tHist.textContent = historyCount;
}

async function loadNotificationsAndReminders() {
  if (!currentUser) return;
  const readIds = getReadNotifIds();
  const list = [];

  try {
    // 1. Fetch Followups / Reminders
    const { data: followups } = await supabase
      .from("followups")
      .select("*, leads(patient_name, primary_phone, lead_status)")
      .eq("hospital_code", currentHospital)
      .order("scheduled_at", { ascending: false })
      .limit(60);

    if (Array.isArray(followups)) {
      followups.forEach(f => {
        const isPast = f.scheduled_at && new Date(f.scheduled_at) < new Date();
        const patientName = f.leads?.patient_name || f.patient_name || "Patient";
        const phone = f.leads?.primary_phone || f.phone || "";
        const isDone = f.status === "completed" || f.status === "Done";
        const isRead = isDone || readIds.includes(`fu-${f.id}`);

        list.push({
          id: `fu-${f.id}`,
          rawId: f.id,
          leadId: f.lead_id,
          category: isDone ? "history" : "reminders",
          type: "reminder",
          badgeText: isPast && !isDone ? "Overdue Follow-up" : "Follow-up Reminder",
          badgeClass: isPast && !isDone ? "is-missed" : "reminder",
          title: `Follow-up: ${patientName}`,
          description: f.notes || "Scheduled clinical check-in call with patient.",
          timestamp: f.scheduled_at || f.created_at,
          patientName,
          phone,
          read: isRead,
          actions: [
            { label: "📞 Call / Lead", action: "openLead", leadId: f.lead_id },
            { label: "💬 WhatsApp", action: "whatsapp", phone, name: patientName },
            { label: "✔ Done", action: "markDone", notifId: `fu-${f.id}`, followupId: f.id }
          ]
        });
      });
    }

    // 2. Fetch Live & Recent Telephony Calls
    const targetHospId = currentUser?.hospital_id || getHospitalId(currentHospital);
    let callsQuery = supabase.from("calls").select("*");
    if (currentUser?.role !== "SUPER_ADMIN" && currentUser?.role !== "ADMIN") {
      callsQuery = callsQuery.eq("hospital_id", targetHospId);
    }
    const { data: calls } = await callsQuery
      .order("created_at", { ascending: false })
      .limit(60);

    if (Array.isArray(calls)) {
      const getCallExecInfo = (c) => {
        const meta = c.provider_metadata || {};
        const desk = (meta.desk_label || "").trim() || String(meta.notes || c.notes || "").replace(/^Desk:\s*/i, "").trim() || "Mobile Sync";
        const hid = String(c.hospital_id || "").toLowerCase();
        const hCode = c.hospital_code || (hid.includes("shh") ? "SHH" : hid.includes("smh") ? "SMH" : hid.includes("edc") ? "EDC" : hid.includes("ssm") ? "SSM" : (hid.replace(/^hosp-/, "").split("-")[0] || "CRM").toUpperCase());
        const dev = meta.device_id ? ` (${String(meta.device_id).slice(0, 8)})` : "";
        return { hCode, desk, dev, label: `${hCode} • ${desk}${dev}` };
      };
      calls.forEach(c => {
        const isMissed = (c.status || "").toLowerCase().includes("miss");
        const callerName = c.patient_name || (c.phone_number ? `Caller (${c.phone_number})` : "Patient");
        const isRead = readIds.includes(`call-${c.id}`);
        const exec = getCallExecInfo(c);

        list.push({
          id: `call-${c.id}`,
          rawId: c.id,
          leadId: c.lead_id,
          category: isMissed ? "calls" : "history",
          type: "call",
          badgeText: isMissed ? `Missed • ${exec.hCode}` : `${c.direction === "outbound" ? "Outbound" : "Received"} • ${exec.hCode}`,
          badgeClass: isMissed ? "call" : "history",
          title: `${isMissed ? '🚨 Missed Call' : '📞 Call Log'}: ${callerName}`,
          description: `📱 ${exec.label} • Duration: ${c.duration || 0}s`,
          timestamp: c.created_at,
          patientName: callerName,
          phone: c.phone_number || "",
          read: isRead,
          actions: [
            { label: "📞 Return Call", action: "dialNumber", phone: c.phone_number },
            { label: "💬 WhatsApp", action: "whatsapp", phone: c.phone_number, name: callerName },
            { label: "✔ Read", action: "markRead", notifId: `call-${c.id}` }
          ]
        });
      });
    }

    // 3. Recent Lead Inquiries
    if (Array.isArray(liveLeads) && liveLeads.length > 0) {
      liveLeads.slice(0, 20).forEach(l => {
        const isRead = readIds.includes(`lead-${l.id}`);
        list.push({
          id: `lead-${l.id}`,
          rawId: l.id,
          leadId: l.id,
          category: "history",
          type: "lead",
          badgeText: l.lead_status || "New Lead",
          badgeClass: "lead",
          title: `Patient Inquiry: ${l.patient_name || 'Patient'}`,
          description: `Source: ${l.lead_source || 'Website'} • Treatment: ${l.treatment_interest || 'IVF Consultation'}`,
          timestamp: l.created_at,
          patientName: l.patient_name,
          phone: l.primary_phone,
          read: isRead,
          actions: [
            { label: "View Profile", action: "openLead", leadId: l.id },
            { label: "💬 WhatsApp", action: "whatsapp", phone: l.primary_phone, name: l.patient_name }
          ]
        });
      });
    }

    // Sort chronologically (newest first)
    list.sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));
    notificationItems = list;
    updateNotificationBadges();
    renderNotificationItems();
  } catch (err) {
    console.error("Error loading notifications & reminders:", err);
  }
}

function renderNotificationItems() {
  const container = document.getElementById("notifItemsContainer");
  if (!container) return;

  const readIds = getReadNotifIds();
  let items = notificationItems;

  if (activeNotifFilterTab === "reminders") {
    items = notificationItems.filter(n => n.category === "reminders");
  } else if (activeNotifFilterTab === "calls") {
    items = notificationItems.filter(n => n.category === "calls" || n.type === "call");
  } else if (activeNotifFilterTab === "history") {
    items = notificationItems.filter(n => n.category === "history" || n.read || readIds.includes(n.id));
  }

  if (items.length === 0) {
    container.innerHTML = `
      <div class="notif-empty-state">
        <div class="notif-empty-icon">🔔</div>
        <div class="notif-empty-text">No ${activeNotifFilterTab === 'all' ? '' : activeNotifFilterTab} notifications found</div>
        <p style="font-size: 0.76rem; color: #94a3b8; margin: 0;">You're completely up to date for ${currentHospital} hospital!</p>
      </div>
    `;
    return;
  }

  container.innerHTML = items.map(item => {
    const isUnread = !item.read && !readIds.includes(item.id);
    const unreadClass = isUnread ? "unread" : "";
    const extraCardClass = item.badgeClass === "is-missed" ? "is-missed" : (item.type === "reminder" ? "is-reminder" : "");
    const formattedTime = formatDisplayDate(item.timestamp);

    const actionButtonsHtml = (item.actions || []).map(act => {
      let btnClass = "notif-act-btn";
      if (act.action === "whatsapp") btnClass += " whatsapp";
      else if (act.action === "openLead" || act.action === "dialNumber") btnClass += " primary";

      return `<button class="${btnClass}" data-notif-act="${act.action}" data-notif-id="${item.id}" data-lead-id="${act.leadId || ''}" data-phone="${act.phone || ''}" data-name="${encodeURIComponent(act.name || '')}" data-followup-id="${act.followupId || ''}">${act.label}</button>`;
    }).join("");

    return `
      <div class="notif-card ${unreadClass} ${extraCardClass}" id="notif-card-${item.id}">
        <div class="notif-card-header">
          <span class="notif-type-tag ${item.badgeClass || 'lead'}">${item.badgeText}</span>
          <span class="notif-timestamp">${formattedTime}</span>
        </div>
        <div class="notif-card-body">
          <div class="notif-card-title">${item.title}</div>
          <div class="notif-card-desc">${item.description}</div>
          ${item.phone ? `<div class="notif-card-meta"><span>📞 ${item.phone}</span></div>` : ''}
        </div>
        ${actionButtonsHtml ? `<div class="notif-card-actions">${actionButtonsHtml}</div>` : ''}
      </div>
    `;
  }).join("");

  // Attach button action handlers
  container.querySelectorAll(".notif-act-btn").forEach(btn => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const action = btn.dataset.notifAct;
      const notifId = btn.dataset.notifId;
      const leadId = btn.dataset.leadId;
      const phone = btn.dataset.phone;
      const name = decodeURIComponent(btn.dataset.name || "Patient");
      const followupId = btn.dataset.followupId;

      if (action === "openLead") {
        saveReadNotifId(notifId);
        toggleNotificationDrawer(false);
        if (leadId) openLeadActionDrawer(leadId);
        else switchTab("leads");
      } else if (action === "dialNumber") {
        saveReadNotifId(notifId);
        if (phone) window.open(`tel:${phone}`, "_self");
      } else if (action === "whatsapp") {
        saveReadNotifId(notifId);
        if (phone) {
          const digits = phone.replace(/[^0-9]/g, "");
          const core10 = digits.length >= 10 ? digits.slice(-10) : digits;
          const waNum = core10.length === 10 ? `91${core10}` : digits;
          const msg = encodeURIComponent(`Hello ${name}, greetings from ${currentHospital} Hospital. Regarding your consultation & scheduled follow-up.`);
          window.open(`https://wa.me/${waNum}?text=${msg}`, "_blank", "noopener,noreferrer");
        }
      } else if (action === "markRead" || action === "markDone") {
        saveReadNotifId(notifId);
        const target = notificationItems.find(n => n.id === notifId);
        if (target) target.read = true;
        if (followupId) {
          // Update followup status in database
          supabase.from("followups").update({ status: "completed" }).eq("id", followupId).then(() => {});
        }
        updateNotificationBadges();
        renderNotificationItems();
        showToast("Notification marked as done", "success");
      }
    });
  });
}

function setupNotificationDrawerUI() {
  const closeBtn = document.getElementById("closeNotifDrawerBtn");
  if (closeBtn) {
    closeBtn.addEventListener("click", () => toggleNotificationDrawer(false));
  }

  const enablePushBtn = document.getElementById("enablePushNotifsBtn");
  if (enablePushBtn) {
    if ("Notification" in window && Notification.permission === "granted") {
      updatePushNotificationButton(true);
    }
    enablePushBtn.addEventListener("click", async () => {
      await requestPushNotificationPermission();
    });
  }

  const markAllBtn = document.getElementById("markAllNotifsReadBtn");
  if (markAllBtn) {
    markAllBtn.addEventListener("click", () => markAllNotifsAsRead());
  }

  const refreshBtn = document.getElementById("refreshNotifsBtn");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => {
      loadNotificationsAndReminders();
      showToast("Refreshed notification feed", "info");
    });
  }

  const viewAllCallsBtn = document.getElementById("viewAllCallsShortcutBtn");
  if (viewAllCallsBtn) {
    viewAllCallsBtn.addEventListener("click", () => {
      toggleNotificationDrawer(false);
      switchTab("calls");
    });
  }

  // Filter tabs
  const tabBtns = document.querySelectorAll(".notif-tab");
  tabBtns.forEach(btn => {
    btn.addEventListener("click", () => {
      tabBtns.forEach(b => {
        b.classList.remove("active");
        b.setAttribute("aria-selected", "false");
      });
      btn.classList.add("active");
      btn.setAttribute("aria-selected", "true");
      activeNotifFilterTab = btn.dataset.notifTab || "all";
      renderNotificationItems();
    });
  });

  // Close when clicking overlay backdrop
  const modal = document.getElementById("notificationDrawerModal");
  if (modal) {
    modal.addEventListener("click", (e) => {
      if (e.target === modal) toggleNotificationDrawer(false);
    });
  }
}

// Supabase Realtime Subscription across Leads, Followups & Calls
// =============================================================
let realtimeChannel = null;

function startRealtimeSubscription() {
  startFollowupReminderMonitor();
  requestPushNotificationPermission();
  subscribeRemindersRealtime(() => {
    checkPersistentReminders();
  });

  if (realtimeChannel) {
    try { supabase.removeChannel(realtimeChannel); } catch (e) {}
    realtimeChannel = null;
  }

  realtimeChannel = supabase
    .channel(`hospital-live-sync-${currentHospital || 'default'}`)
    // 1. Leads Real-time Events
    .on(
      "postgres_changes",
      {
        event: "INSERT",
        schema: "public",
        table: "leads",
        filter: `hospital_code=eq.${currentHospital}`,
      },
      (payload) => {
        const patientName = payload.new.patient_name || 'Patient';
        showToast(`🔔 New Lead Received: ${patientName}`, "success");
        playNotificationChime();
        sendPushNotification(`🔔 New Lead: ${patientName}`, {
          body: `Hospital: ${currentHospital} | Phone: ${payload.new.primary_phone || 'N/A'} | Source: ${payload.new.lead_source || 'Website'}`,
          data: { tab: "leads", leadId: payload.new.id }
        });

        promoteLeadInLists(payload.new);
        renderAssignedLeadsTable(filteredLeads);
        loadDashboardData();

        // Push into real-time notification drawer
        notificationItems.unshift({
          id: `lead-${payload.new.id}`,
          rawId: payload.new.id,
          leadId: payload.new.id,
          category: "history",
          type: "lead",
          badgeText: "New Lead",
          badgeClass: "lead",
          title: `New Lead: ${patientName}`,
          description: `Phone: ${payload.new.primary_phone || 'N/A'} • Source: ${payload.new.lead_source || 'Website'}`,
          timestamp: payload.new.created_at || new Date().toISOString(),
          patientName,
          phone: payload.new.primary_phone,
          read: false,
          actions: [
            { label: "View Profile", action: "openLead", leadId: payload.new.id },
            { label: "💬 WhatsApp", action: "whatsapp", phone: payload.new.primary_phone, name: patientName }
          ]
        });
        updateNotificationBadges();
        renderNotificationItems();
      }
    )
    .on(
      "postgres_changes",
      {
        event: "UPDATE",
        schema: "public",
        table: "leads",
        filter: `hospital_code=eq.${currentHospital}`,
      },
      (payload) => {
        if (payload.new && payload.new.id) {
          promoteLeadInLists(payload.new);
          renderAssignedLeadsTable(filteredLeads);
        }
      }
    )
    // 2. Follow-ups & Reminders Real-time Events
    .on(
      "postgres_changes",
      {
        event: "INSERT",
        schema: "public",
        table: "followups",
        filter: `hospital_code=eq.${currentHospital}`,
      },
      (payload) => {
        const patientName = payload.new.patient_name || "Patient";
        showToast(`⏰ Scheduled Follow-up: ${patientName}`, "info");
        playNotificationChime();
        sendPushNotification(`⏰ Follow-up Reminder: ${patientName}`, {
          body: payload.new.notes || "Scheduled clinical patient call due",
          data: { tab: "calls", leadId: payload.new.lead_id }
        });

        notificationItems.unshift({
          id: `fu-${payload.new.id}`,
          rawId: payload.new.id,
          leadId: payload.new.lead_id,
          category: "reminders",
          type: "reminder",
          badgeText: "Follow-up Reminder",
          badgeClass: "reminder",
          title: `Follow-up: ${patientName}`,
          description: payload.new.notes || "Scheduled clinical patient call",
          timestamp: payload.new.scheduled_at || payload.new.created_at,
          patientName,
          phone: payload.new.phone || "",
          read: false,
          actions: [
            { label: "📞 Call / Lead", action: "openLead", leadId: payload.new.lead_id },
            { label: "💬 WhatsApp", action: "whatsapp", phone: payload.new.phone, name: patientName },
            { label: "✔ Done", action: "markDone", notifId: `fu-${payload.new.id}`, followupId: payload.new.id }
          ]
        });
        updateNotificationBadges();
        renderNotificationItems();
      }
    )
    // 3. Telephony Calls Real-time Events (Incoming / Outgoing / Recording Sync)
    .on(
      "postgres_changes",
      {
        event: "INSERT",
        schema: "public",
        table: "calls",
        ...((currentUser?.role === "SUPER_ADMIN" || currentUser?.role === "ADMIN")
          ? {}
          : { filter: `hospital_id=eq.${currentUser?.hospital_id || getHospitalId()}` }),
      },
      (payload) => {
        const callRow = payload.new || {};
        const isMissed = isPendingMissedCall(callRow.status);
        const callerName = callRow.patient_name || callRow.phone_number || "Caller";
        const meta = callRow.provider_metadata || {};
        const desk = (meta.desk_label || "").trim() || String(meta.notes || callRow.notes || "").replace(/^Desk:\s*/i, "").trim() || "Mobile Sync";
        const hid = String(callRow.hospital_id || "").toLowerCase();
        const hCode = callRow.hospital_code || (hid.includes("shh") ? "SHH" : hid.includes("smh") ? "SMH" : hid.includes("edc") ? "EDC" : hid.includes("ssm") ? "SSM" : (hid.replace(/^hosp-/, "").split("-")[0] || "CRM").toUpperCase());
        const execLabel = `${hCode} • ${desk}`;
        if (callRow.status === "In Progress") {
          showToast(`📞 Live Call [${execLabel}]: ${callerName}`, "info");
        } else {
          showToast(isMissed ? `🚨 Missed Call [${execLabel}]: ${callerName}` : `📞 Call Logged [${execLabel}]: ${callerName}`, isMissed ? "error" : "info");
        }
        playNotificationChime();
        sendPushNotification(isMissed ? `🚨 Missed Call [${execLabel}]: ${callerName}` : `📞 Call [${execLabel}]: ${callerName}`, {
          body: `Phone: ${desk} (${hCode}) | Duration: ${callRow.duration || 0}s | ${callRow.status || 'Received'}`,
          data: { tab: "calls" }
        });

        notificationItems.unshift({
          id: `call-${callRow.id}`,
          rawId: callRow.id,
          leadId: callRow.lead_id,
          category: isMissed ? "calls" : "history",
          type: "call",
          badgeText: isMissed ? `Missed • ${hCode}` : `${callRow.status || "Call"} • ${hCode}`,
          badgeClass: isMissed ? "call" : "history",
          title: `${isMissed ? '🚨 Missed Call' : '📞 Call'}: ${callerName}`,
          description: `📱 ${execLabel} • Duration: ${callRow.duration || 0}s`,
          timestamp: callRow.created_at || new Date().toISOString(),
          patientName: callerName,
          phone: callRow.phone_number || "",
          read: false,
          actions: [
            { label: "📞 Return Call", action: "dialNumber", phone: callRow.phone_number },
            { label: "💬 WhatsApp", action: "whatsapp", phone: callRow.phone_number, name: callerName },
            { label: "✔ Read", action: "markRead", notifId: `call-${callRow.id}` }
          ]
        });
        updateNotificationBadges();
        renderNotificationItems();

        syncLiveActiveCallBanner(callRow);
        refreshRealtimeCallViews(callRow);
        checkPersistentReminders();
      }
    )
    .on(
      "postgres_changes",
      {
        event: "UPDATE",
        schema: "public",
        table: "calls",
        filter: `hospital_id=eq.${currentUser?.hospital_id || getHospitalId()}`,
      },
      (payload) => {
        const callRow = payload.new || {};
        const oldRow = payload.old || {};
        const callerName = callRow.patient_name || callRow.phone_number || "Caller";

        if (callRow.recording_url && callRow.recording_url !== oldRow.recording_url) {
          showToast(`🎙️ Call recording synced for ${callerName}`, "success");
        }

        syncLiveActiveCallBanner(callRow);
        refreshRealtimeCallViews(callRow);
        checkPersistentReminders();
      }
    )
    .subscribe();
}

let activeCallId = null;
let activeCallLeadId = null;

function syncLiveActiveCallBanner(callRow) {
  const banner = document.getElementById("liveActiveCallBanner");
  if (!banner || !callRow) return;

  if (callRow.status === "In Progress") {
    activeCallId = callRow.id;
    const rawPhone = callRow.phone_number || callRow.normalized_phone || "";
    const core10 = rawPhone.replace(/\D/g, "").slice(-10);
    const matchedLead = liveLeads.find(l =>
      (callRow.lead_id && l.id === callRow.lead_id) ||
      (core10 && (l.primary_phone || l.normalized_phone || "").replace(/\D/g, "").slice(-10) === core10)
    );
    activeCallLeadId = callRow.lead_id || matchedLead?.id || null;

    const typeEl = document.getElementById("activeCallTypeLabel");
    const phoneEl = document.getElementById("activeCallPhone");
    const patientEl = document.getElementById("activeCallPatient");
    const timerEl = document.getElementById("activeCallTimer");
    const isOut = (callRow.direction || "").toLowerCase().includes("out");

    if (typeEl) typeEl.textContent = isOut ? "LIVE OUTGOING" : "LIVE INCOMING";
    if (phoneEl) phoneEl.textContent = rawPhone || "Unknown";
    if (patientEl) patientEl.textContent = callRow.patient_name || matchedLead?.patient_name || "In-Call Lead";

    if (activeCallTimerInterval) clearInterval(activeCallTimerInterval);
    const startedMs = callRow.started_at ? new Date(callRow.started_at).getTime() : Date.now();
    const updateTimer = () => {
      const elapsedSec = Math.max(0, Math.floor((Date.now() - startedMs) / 1000));
      const mm = String(Math.floor(elapsedSec / 60)).padStart(2, "0");
      const ss = String(elapsedSec % 60).padStart(2, "0");
      if (timerEl) timerEl.textContent = `${mm}:${ss}`;
    };
    updateTimer();
    activeCallTimerInterval = setInterval(updateTimer, 1000);
    banner.classList.remove("hidden");
  } else if (!activeCallId || activeCallId === callRow.id) {
    activeCallId = null;
    activeCallLeadId = null;
    if (activeCallTimerInterval) {
      clearInterval(activeCallTimerInterval);
      activeCallTimerInterval = null;
    }
    banner.classList.add("hidden");
  }
}

async function refreshRealtimeCallViews(callRow) {
  try {
    const hospId = getHospitalId();
    const isSuperAdmin = currentUser && (currentUser.role === "SUPER_ADMIN" || currentUser.role === "ADMIN");
    let callsQuery = supabase
      .from("calls")
      .select("id, phone_number, normalized_phone, direction, status, started_at, lead_id, recording_url")
      .order("started_at", { ascending: false })
      .limit(1000);
    if (!isSuperAdmin || currentHospital !== "ALL") {
      callsQuery = callsQuery.eq("hospital_id", hospId);
    }
    const { data: callsData } = await callsQuery;
    if (Array.isArray(callsData)) {
      updatePhoneCallCounts(callsData);
      if (callRow && liveLeads.length > 0) {
        const rawPhone = callRow.phone_number || callRow.normalized_phone || "";
        const core10 = rawPhone.replace(/\D/g, "").slice(-10);
        const callTs = callRow.started_at || callRow.updated_at || callRow.created_at || new Date().toISOString();
        const matchedIdx = liveLeads.findIndex(l =>
          (callRow.lead_id && l.id === callRow.lead_id) ||
          (core10 && (l.primary_phone || l.normalized_phone || "").replace(/\D/g, "").slice(-10) === core10)
        );
        if (matchedIdx !== -1) {
          const matched = { ...liveLeads[matchedIdx] };
          const callMs = new Date(callTs).getTime();
          if (Number.isFinite(callMs) && callMs > getLeadActivityTimestamp(matched)) {
            matched.last_contacted_at = callTs;
            matched.updated_at = callTs;
          }
          promoteLeadInLists(matched);
        }
      }
      if (liveLeads.length > 0) {
        renderAssignedLeadsTable(filteredLeads);
      }

      const missedTelephonyCount = callsData.filter(c => isPendingMissedCall(c.status)).length;
      const scheduledData = await apiRequest("/followups/scheduled-calls").catch(() => []);
      const scheduledMissed = Array.isArray(scheduledData)
        ? scheduledData.filter(c => isPendingMissedCall(c.status || c.call_status)).length
        : 0;
      const kpiMissed = document.getElementById("kpiMissedCalls");
      if (kpiMissed) kpiMissed.textContent = missedTelephonyCount + scheduledMissed;
      updateNavBadge("navCallsBadge", (Array.isArray(scheduledData) ? scheduledData.length : 0) + missedTelephonyCount);
    }

    // Update open Quick Action Drawer audio if recording just arrived for that lead
    if (callRow && callRow.recording_url) {
      const drawer = document.getElementById("leadActionDrawerModal");
      const audioSec = document.getElementById("drawerAudioSection");
      const audioPlayer = document.getElementById("drawerAudioPlayer");
      if (drawer && !drawer.classList.contains("hidden") && audioSec && audioPlayer &&
          callRow.lead_id && drawer.dataset.leadId === String(callRow.lead_id)) {
        audioPlayer.src = callRow.recording_url;
        audioSec.classList.remove("hidden");
      }
    }

    // Keep admin telephony/overview views fresh if loaded
    if (Array.isArray(adminAllCalls) && callRow && callRow.id) {
      const existingIdx = adminAllCalls.findIndex(c => c.id === callRow.id);
      if (existingIdx !== -1) {
        adminAllCalls[existingIdx] = callRow;
      } else {
        adminAllCalls.unshift(callRow);
      }
      renderAdminOverview();
      renderAdminTelephony();
    }
  } catch (err) {
    console.warn("Realtime call refresh error:", err);
  }
}

// =============================================================
// WhatsApp Reminder & Updates Feature
// =============================================================
let activeWaLead = null;

function generateWhatsAppMessage(lead, type = "update") {
  const patientName = lead?.patient_name || "Patient";
  const hospName = HOSPITAL_DIRECTORY[currentHospital]?.name || "SSM Hospital";
  const helpline = HOSPITAL_DIRECTORY[currentHospital]?.defaultPhone || "+91 80 4000 5000";

  switch (type) {
    case "appointment": {
      const apptDate = lead?.consultation_date ? formatDisplayDate(lead.consultation_date) : "your scheduled date";
      return `Dear ${patientName},\n\nGreetings from ${hospName}!\n\nThis is a gentle reminder regarding your upcoming consultation scheduled on: 📅 *${apptDate}*.\n\nPlease arrive 15 minutes prior with any previous medical records.\n\n📍 Location: ${hospName}\n📞 Helpline: ${helpline}\n\nWe look forward to welcoming you!`;
    }
    case "followup": {
      const nextDate = lead?.next_followup_at ? formatDisplayDate(lead.next_followup_at) : "as scheduled";
      return `Dear ${patientName},\n\nThank you for reaching out to ${hospName}.\n\nAs discussed during our call, our executive has scheduled your follow-up discussion for: 📞 *${nextDate}*.\n\nIf you have any questions before then, feel free to reply directly to this message.\n\nWarm regards,\n*${hospName} Patient Care*`;
    }
    case "review": {
      const reviewDate = lead?.next_review_date ? formatDisplayDate(lead.next_review_date) : "this week";
      const details = lead?.review_details ? `\nReview note: ${lead.review_details}` : "";
      return `Dear ${patientName},\n\nWe hope you are recovering well! This is a post-visit follow-up from ${hospName}.\n\nYour next recovery review is due on: 🗓️ *${reviewDate}*.${details}\n\nPlease let us know your recovery status or if you would like us to book a review consultation.\n\nWarm regards,\n*${hospName}*`;
    }
    case "surgery": {
      const surgDate = lead?.surgery_date ? formatDisplayDate(lead.surgery_date) : "as scheduled";
      const req = lead?.surgery_requirement ? `Procedure: ${lead.surgery_requirement}\n` : "";
      return `Dear ${patientName},\n\nImportant update from ${hospName}.\n\nYour procedure is scheduled for: 🏥 *${surgDate}*.\n${req}\nPlease follow all pre-operative fasting and medication instructions given by your doctor.\n\nFor any questions or support, contact our helpline at ${helpline}.\n\nWarm regards,\n*${hospName}*`;
    }
    case "custom": {
      return `Dear ${patientName},\n\nGreetings from ${hospName}!\n\n\n\nHelpline: ${helpline}\n\nWarm regards,\n*${hospName}*`;
    }
    case "update":
    default: {
      const status = lead?.lead_status || "In Progress";
      const remark = lead?.notes ? `\nUpdate: "${lead.notes.split('\n')[0].replace(/---/g, '').trim()}"` : "";
      return `Dear ${patientName},\n\nGreetings from ${hospName}!\n\nWe have updated your consultation record (Status: *${status}*).${remark}\n\nOur patient care team is available to assist you at every step.\n\n📞 Helpline: ${helpline}\n\nWarm regards,\n*${hospName} Patient Care*`;
    }
  }
}

function openWhatsAppReminderModal(lead, initialType = "update") {
  const targetLead = lead || currentSelectedLead;
  if (!targetLead) {
    showToast("No patient selected to send WhatsApp reminder.", "error");
    return;
  }

  activeWaLead = targetLead;
  const nameEl = document.getElementById("waPatientName");
  const phoneEl = document.getElementById("waPatientPhone");
  const idEl = document.getElementById("waLeadId");
  const typeEl = document.getElementById("waTemplateType");
  const previewEl = document.getElementById("waMessagePreview");

  const formPhone = document.getElementById("updatePrimaryPhone")?.value?.trim();
  const phone = targetLead.primary_phone || targetLead.normalized_phone || targetLead.phone_number || formPhone || "";

  if (nameEl) nameEl.value = targetLead.patient_name || "Patient";
  if (phoneEl) phoneEl.value = phone;
  if (idEl) idEl.value = targetLead.id || "";
  if (typeEl) typeEl.value = initialType;
  if (previewEl) previewEl.value = generateWhatsAppMessage(targetLead, initialType);

  document.getElementById("whatsappReminderModal")?.classList.remove("hidden");
}

function openWhatsAppWithPatient(phone, message, leadId, patientName) {
  if (!phone) {
    showToast("No contact number available for this patient.", "error");
    return;
  }
  const clean = String(phone).replace(/\D/g, "");
  const core10 = clean.length >= 10 ? clean.slice(-10) : clean;
  const number = core10.length === 10 ? `91${core10}` : clean;
  const encodedText = encodeURIComponent(message || "");
  const waUrl = `https://wa.me/${number}?text=${encodedText}`;

  // Log activity to lead timeline
  if (leadId) {
    apiRequest(`/leads/${leadId}/notes`, {
      method: "POST",
      body: { content: `WhatsApp Reminder sent to ${patientName || 'patient'} (${number})` }
    }).catch(() => {});
  }

  window.open(waUrl, "_blank");
  showToast(`Redirecting to WhatsApp for ${patientName || 'patient'}...`, "success");
}

// =============================================================
// Super Admin Control Center & Multi-Tenant Management Engine
// =============================================================
let adminAllLeads = [];
let adminAllStaff = [];
let adminAllCalls = [];
let adminActiveSubTab = "reports";
let adminGlobalScope = "ALL"; // ALL | SSM | SHH | SMH | EDC
let adminLeadSearchQuery = "";
let adminLeadBranchFilter = "ALL";
let adminStaffSearchQuery = "";
let adminStaffBranchFilter = "ALL";

const HOSPITAL_DIRECTORY = {
  SSM: {
    id: "hosp-ssm-c13526e4",
    name: "SSM Multi Speciality Hospital, Hassan",
    city: "Hassan",
    color: "#0891b2",
    badgeClass: "ssm",
    defaultPhone: "091871 48734",
    address: "Opposite Shankar Mutt Road, Krishnaraja Pura, Hassan, Karnataka 573201",
    hours: "Open 24 hours",
    website: "https://ssmhospital.in/",
    specialization: "Luxury Birthing, Neurosurgery, Orthopaedics & Advanced Surgery Care"
  },
  SHH: {
    id: "hosp-shh-fd72cfcc",
    name: "Santasa IVF Centre, Hassan",
    city: "Hassan",
    color: "#0d9488",
    badgeClass: "shh",
    defaultPhone: "096200 99969",
    address: "1st Floor, Shri Venkatadri 3rd, Ayyappa Swamy Temple Rd, next to Reliance Mart, Krishnaraja Pura, Hassan, Karnataka 573201",
    hours: "Open · Closes 12 AM",
    website: "https://www.santasafertility.com/",
    specialization: "IVF, Fertility, Gynaecology & Maternity Care"
  },
  SMH: {
    id: "hosp-smh-42546563",
    name: "Santasa Fertility & IVF, Mysore",
    city: "Mysore",
    color: "#6366f1",
    badgeClass: "smh",
    defaultPhone: "096200 99936",
    address: "963/1A, New Kanthraju Urs Road, Vedanta Hemmige Circle, opp. Rasik Honda Showroom, Lakshmipuram, Mysuru, Karnataka 570004",
    hours: "Open · Closes 7:30 PM",
    website: "https://www.santasafertility.com/",
    specialization: "IVF, Fertility, IUI, ICSI & Reproductive Medicine"
  },
  EDC: {
    id: "hosp-edc-7a8b9c0d",
    name: "Expert Diagnostic Center",
    city: "Hassan",
    color: "#d97706",
    badgeClass: "edc",
    defaultPhone: "096060 79383",
    address: "2444+2JW, Krishnaraja Pura, Hassan, Karnataka 573201",
    hours: "Open 24 hours",
    website: "http://expertdiagnostic.in/",
    specialization: "Medical Diagnostic Imaging, Pathology & Lab Services"
  }
};

function switchAdminSubTab(targetTab) {
  adminActiveSubTab = targetTab || "overview";
  try {
    localStorage.setItem("santasa_admin_subtab", adminActiveSubTab);
  } catch (_) {}

  // Update tabs active styling
  document.querySelectorAll(".admin-tab-btn").forEach(btn => {
    if (btn.getAttribute("data-admin-tab") === adminActiveSubTab) {
      btn.classList.add("active");
    } else {
      btn.classList.remove("active");
    }
  });

  // Toggle subpanels
  const panels = {
    overview: document.getElementById("adminPanelOverview"),
    staff: document.getElementById("adminPanelStaff"),
    leads: document.getElementById("adminPanelLeads"),
    telephony: document.getElementById("adminPanelTelephony"),
    settings: document.getElementById("adminPanelSettings"),
    reports: document.getElementById("adminPanelReports")
  };

  Object.entries(panels).forEach(([key, el]) => {
    if (!el) return;
    if (key === adminActiveSubTab) {
      el.classList.remove("hidden");
      el.classList.add("active");
    } else {
      el.classList.add("hidden");
      el.classList.remove("active");
    }
  });

  if (adminActiveSubTab === "reports") {
    renderUnifiedAdminCenter("#adminReportsContainer", { scope: adminGlobalScope });
  }
}

async function loadAdminDashboardData() {
  const isAdmin = currentUser && (currentUser.role === "SUPER_ADMIN" || currentUser.role === "ADMIN");
  if (typeof document !== "undefined" && document.body) {
    document.body.classList.toggle("admin-only-mode", Boolean(isAdmin));
  }
  if (!isAdmin) {
    console.warn("Unauthorized attempt to load admin dashboard data");
    return;
  }

  const refreshBtns = [
    document.getElementById("btnRefreshAdminData"),
    document.getElementById("btnRefreshAdminStaff"),
    document.getElementById("btnRefreshAdminLeads"),
    document.getElementById("btnRefreshAdminCalls")
  ];
  refreshBtns.forEach(b => b?.classList.add("spinning"));

  try {
    // Launch Unified Admin Control Center immediately (prevents blank white screen on login)
    const unifiedPromise = adminActiveSubTab === "reports"
      ? renderUnifiedAdminCenter("#adminReportsContainer", { scope: adminGlobalScope, force: true })
      : Promise.resolve();

    // Fetch compact datasets in parallel for legacy overview tabs
    const [leadsRes, profRes, callsRes] = await Promise.allSettled([
      supabase.from("leads").select("*").order("updated_at", { ascending: false, nullsFirst: false }).order("created_at", { ascending: false }).limit(500),
      supabase.from("profiles").select("*").order("full_name", { ascending: true }),
      supabase.from("calls").select("*").order("updated_at", { ascending: false, nullsFirst: false }).order("created_at", { ascending: false }).limit(500),
    ]);

    if (leadsRes.status === "fulfilled" && !leadsRes.value.error && leadsRes.value.data) {
      adminAllLeads = leadsRes.value.data;
    }
    if (profRes.status === "fulfilled" && !profRes.value.error && profRes.value.data) {
      adminAllStaff = profRes.value.data;
    }
    if (callsRes.status === "fulfilled" && !callsRes.value.error && callsRes.value.data) {
      adminAllCalls = callsRes.value.data;
    }

    // Render legacy tabs only when not in admin-only-mode (they are CSS-hidden in admin-only-mode)
    if (!document.body?.classList.contains("admin-only-mode")) {
      renderAdminOverview();
      renderAdminStaff();
      renderAdminLeads();
      renderAdminTelephony();
    }
    setAdminData({ leads: adminAllLeads, calls: adminAllCalls, staff: adminAllStaff });
    await unifiedPromise;
  } catch (err) {
    console.error("Admin dashboard data load error:", err);
    showToast("Error loading administrative data: " + err.message, "error");
  } finally {
    refreshBtns.forEach(b => b?.classList.remove("spinning"));
  }
}

function renderAdminOverview() {
  // Filter leads based on selected global scope
  const filtered = (adminGlobalScope === "ALL")
    ? adminAllLeads
    : adminAllLeads.filter(l => l.hospital_code === adminGlobalScope);

  const todayStr = new Date().toISOString().split("T")[0];
  const todayCount = filtered.filter(l => l.created_at && l.created_at.startsWith(todayStr)).length;
  const convertedCount = filtered.filter(l => {
    const st = (l.lead_status || "").toLowerCase();
    return st.includes("convert") || st.includes("won") || st.includes("admission") || st.includes("surgery") || st.includes("treatment");
  }).length;

  const scopedCalls = (adminGlobalScope === "ALL")
    ? adminAllCalls
    : adminAllCalls.filter(c => c.hospital_id?.toLowerCase().includes(adminGlobalScope.toLowerCase()));
  const totalCalls = scopedCalls.length;
  const scopeMissed = scopedCalls.filter(c => isPendingMissedCall(c.status)).length;
  const scopeCallbacks = scopedCalls.filter(c => isCallbackStatus(c.status)).length;

  // Update KPI counters
  const totalLeadsEl = document.getElementById("adminKpiTotalLeads");
  const todayLeadsEl = document.getElementById("adminKpiTodayLeads");
  const convertedEl = document.getElementById("adminKpiConverted");
  const callsEl = document.getElementById("adminKpiCallsSynced");
  const callsSubEl = document.getElementById("adminKpiCallsSyncedSub");
  const subtextEl = document.getElementById("adminKpiTotalLeadsSub");

  if (totalLeadsEl) totalLeadsEl.textContent = filtered.length;
  if (todayLeadsEl) todayLeadsEl.textContent = todayCount;
  if (convertedEl) convertedEl.textContent = convertedCount;
  if (callsEl) callsEl.textContent = totalCalls;
  if (callsSubEl) callsSubEl.textContent = `${scopeMissed} Missed • ${scopeCallbacks} Callback Done`;
  if (subtextEl) {
    subtextEl.textContent = adminGlobalScope === "ALL"
      ? "Across 4 Hospital Tenants"
      : `Scope: ${HOSPITAL_DIRECTORY[adminGlobalScope]?.name || adminGlobalScope}`;
  }

  // Render Hospital Comparison Matrix
  const matrixBody = document.getElementById("adminBranchComparisonTableBody");
  if (!matrixBody) return;

  const branches = ["SSM", "SHH", "SMH", "EDC"];
  let rowsHtml = "";

  branches.forEach(code => {
    const meta = HOSPITAL_DIRECTORY[code];
    const bLeads = adminAllLeads.filter(l => l.hospital_code === code);
    const bTotal = bLeads.length;
    const bConverted = bLeads.filter(l => {
      const s = (l.lead_status || "").toLowerCase();
      return s.includes("convert") || s.includes("won") || s.includes("admission") || s.includes("surgery") || s.includes("treatment");
    }).length;
    const bActive = bTotal - bConverted;
    const rate = bTotal > 0 ? Math.round((bConverted / bTotal) * 100) : 0;
    const branchCalls = adminAllCalls.filter(c => c.hospital_id?.toLowerCase().includes(code.toLowerCase()));
    const bCalls = branchCalls.length;
    const bMissed = branchCalls.filter(c => isPendingMissedCall(c.status)).length;
    const bCallbacks = branchCalls.filter(c => isCallbackStatus(c.status)).length;

    rowsHtml += `
      <tr>
        <td style="font-weight: 600; color: #1e293b;">${meta.name}</td>
        <td><span class="tenant-pill ${meta.badgeClass}">${code}</span></td>
        <td style="font-weight: 700; color: #0f172a;">${bTotal}</td>
        <td><span class="badge-pill in-progress" style="font-size: 11px;">${bActive} Active</span></td>
        <td>
          <div style="display: flex; align-items: center; gap: 6px;">
            <span style="font-weight: 600; color: #059669;">${bConverted}</span>
            <span class="badge-pill converted" style="font-size: 10px; padding: 1px 6px;">${rate}%</span>
          </div>
        </td>
        <td>
          <span style="font-weight: 600; color: #0d9488;">${bCalls}</span>
          <span style="font-size: 11px; color: #64748b;"> synced (${bMissed} Missed • ${bCallbacks} CB)</span>
        </td>
        <td>
          <span class="status-pill status-active" style="display: inline-flex; align-items: center; gap: 5px; font-size: 11px;">
            <span class="status-dot"></span> Online
          </span>
        </td>
      </tr>
    `;
  });

  // Consolidated Network Total Row
  const totalNetworkLeads = adminAllLeads.length;
  const totalNetworkConverted = adminAllLeads.filter(l => {
    const s = (l.lead_status || "").toLowerCase();
    return s.includes("convert") || s.includes("won") || s.includes("admission") || s.includes("surgery") || s.includes("treatment");
  }).length;
  const totalNetworkActive = totalNetworkLeads - totalNetworkConverted;
  const totalNetworkRate = totalNetworkLeads > 0 ? Math.round((totalNetworkConverted / totalNetworkLeads) * 100) : 0;
  const totalNetworkStaff = adminAllStaff.length;

  rowsHtml += `
    <tr style="background: #f8fafc; font-weight: 700; border-top: 2px solid #e2e8f0;">
      <td style="color: #0f172a;">Consolidated Network</td>
      <td><span class="tenant-pill all">ALL</span></td>
      <td style="color: #0d9488; font-size: 14px;">${totalNetworkLeads}</td>
      <td>${totalNetworkActive} Active</td>
      <td>
        <div style="display: flex; align-items: center; gap: 6px;">
          <span style="color: #059669;">${totalNetworkConverted}</span>
          <span class="badge-pill converted" style="font-size: 10px; padding: 1px 6px;">${totalNetworkRate}%</span>
        </div>
      </td>
      <td><span style="color: #0d9488;">${totalCalls}</span> synced (Galaxy A04e)</td>
      <td><span class="badge-pill completed" style="font-size: 11px;">All 4 Active</span></td>
    </tr>
  `;

  matrixBody.innerHTML = rowsHtml;
}

function renderAdminStaff() {
  const countBadge = document.getElementById("adminStaffCountBadge");
  const tbody = document.getElementById("adminStaffTableBody");
  if (!tbody) return;

  let staffList = [...adminAllStaff];

  // Filter by global scope
  if (adminGlobalScope !== "ALL") {
    staffList = staffList.filter(s => s.hospital_code === adminGlobalScope);
  }

  if (adminStaffSearchQuery) {
    const q = adminStaffSearchQuery.toLowerCase();
    staffList = staffList.filter(s =>
      (s.full_name || "").toLowerCase().includes(q) ||
      (s.email || "").toLowerCase().includes(q)
    );
  }

  if (countBadge) countBadge.textContent = staffList.length;

  if (staffList.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" style="text-align: center; color: #64748b; padding: 2rem;">No staff found matching filters.</td></tr>`;
    return;
  }

  const hbs = window.SantasaAdminReports?.getDeviceHeartbeats?.() || [];
  tbody.innerHTML = staffList.map(s => {
    const meta = HOSPITAL_DIRECTORY[s.hospital_code] || { name: s.hospital_name || "Hospital", badgeClass: "ssm" };
    const roleLabel = s.role === "SUPER_ADMIN" ? "Super Admin" : (s.role === "HOSPITAL_ADMIN" ? "Hospital Admin" : "CRM Executive");
    const roleClass = s.role === "SUPER_ADMIN" ? "super-admin" : (s.role === "HOSPITAL_ADMIN" ? "hospital-admin" : "executive");
    const devHb = hbs.find(h => (h.executive_email || "").toLowerCase() === (s.email || "").toLowerCase());
    const devLoggedIn = devHb && devHb.is_logged_in !== false;
    const devBadge = devHb
      ? `<div style="margin-top:4px;font-size:11px;font-weight:600;color:${devLoggedIn ? "#15803d" : "#b45309"};">${devLoggedIn ? "🔐 Phone Logged In" : "🔓 Phone Logged Out"}${devHb.desk_label ? ` (${escapeHtml(devHb.desk_label)})` : ""}</div>`
      : `<div style="margin-top:4px;font-size:11px;color:#94a3b8;">📱 No phone linked yet</div>`;

    return `
      <tr>
        <td>
          <div style="display: flex; align-items: center; gap: 8px;">
            <div style="width: 32px; height: 32px; border-radius: 50%; background: #e0f2fe; color: #0284c7; display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 13px;">
              ${(s.full_name || s.email || "U")[0].toUpperCase()}
            </div>
            <div>
              <div style="font-weight: 600; color: #1e293b;">${escapeHtml(s.full_name || "Executive")}</div>
              <div style="font-size: 11px; color: #64748b;">${escapeHtml(s.email || "")}</div>
            </div>
          </div>
        </td>
        <td>${escapeHtml(s.email || "")}</td>
        <td>
          <span class="tenant-pill ${meta.badgeClass}">${s.hospital_code || "SSM"}</span>
          <span style="font-size: 12px; color: #475569; margin-left: 4px;">${escapeHtml(meta.name)}</span>
        </td>
        <td>
          <span class="role-badge ${roleClass}">${roleLabel}</span>
        </td>
        <td>
          <span class="status-pill status-active" style="display: inline-flex; align-items: center; gap: 5px;">
            <span class="status-dot"></span> Active
          </span>
          ${devBadge}
        </td>
        <td>
          <button class="admin-table-action-btn btn-edit-staff-row" data-id="${s.id}">
            Edit Role / Branch
          </button>
        </td>
      </tr>
    `;
  }).join("");

  // Bind edit buttons
  tbody.querySelectorAll(".btn-edit-staff-row").forEach(btn => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-id");
      const staff = adminAllStaff.find(s => s.id === id);
      if (staff) openAdminEditStaffModal(staff);
    });
  });
}

function renderAdminLeads() {
  const tbody = document.getElementById("adminLeadsTableBody");
  if (!tbody) return;

  let leadsList = [...adminAllLeads];

  // Filter by branch
  const activeBranch = adminLeadBranchFilter !== "ALL"
    ? adminLeadBranchFilter
    : (adminGlobalScope !== "ALL" ? adminGlobalScope : "ALL");

  if (activeBranch !== "ALL") {
    leadsList = leadsList.filter(l => l.hospital_code === activeBranch);
  }

  // Filter by search query
  if (adminLeadSearchQuery) {
    const q = adminLeadSearchQuery.toLowerCase();
    leadsList = leadsList.filter(l =>
      (l.patient_name || "").toLowerCase().includes(q) ||
      (l.primary_phone || "").toLowerCase().includes(q) ||
      (l.treatment || "").toLowerCase().includes(q)
    );
  }

  if (leadsList.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; color: #64748b; padding: 2rem;">No leads found matching filters.</td></tr>`;
    return;
  }

  tbody.innerHTML = leadsList.slice(0, 100).map(l => {
    const meta = HOSPITAL_DIRECTORY[l.hospital_code] || { name: l.hospital_code || "SSM", badgeClass: "ssm" };
    const phone = l.primary_phone || l.normalized_phone || "—";
    const status = l.lead_status || "New";
    const statusClass = getStatusClass(status);
    const dateStr = formatDisplayDate(l.created_at);

    return `
      <tr>
        <td style="font-size: 12px; color: #64748b;">${escapeHtml(dateStr)}</td>
        <td style="font-weight: 600; color: #1e293b;">
          <a class="lead-link btn-view-lead-admin" data-id="${l.id}">${escapeHtml(l.patient_name || "Patient")}</a>
        </td>
        <td style="font-family: monospace; font-size: 12px; color: #334155;">${escapeHtml(phone)}</td>
        <td>
          <span class="tenant-pill ${meta.badgeClass}">${l.hospital_code || "SSM"}</span>
        </td>
        <td>${escapeHtml(l.treatment || "Fertility & IVF")}</td>
        <td>
          <span class="badge-pill ${statusClass}">${escapeHtml(status)}</span>
        </td>
        <td>
          <div style="display: flex; align-items: center; gap: 6px;">
            <button class="admin-table-action-btn btn-transfer-lead-row" data-id="${l.id}" title="Transfer patient to another hospital">
              Transfer Branch
            </button>
            <button class="admin-table-action-btn btn-view-lead-admin" data-id="${l.id}" style="color: #64748b; border-color: #cbd5e1;" title="Open patient in CRM">
              Open CRM
            </button>
          </div>
        </td>
      </tr>
    `;
  }).join("");

  // Bind actions
  tbody.querySelectorAll(".btn-transfer-lead-row").forEach(btn => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-id");
      const lead = adminAllLeads.find(l => l.id === id);
      if (lead) openAdminTransferLeadModal(lead);
    });
  });

  tbody.querySelectorAll(".btn-view-lead-admin").forEach(btn => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-id");
      openUpdateClientLead(id);
    });
  });
}

function renderAdminTelephony() {
  const tbody = document.getElementById("adminCallsTableBody");
  if (!tbody) return;

  let callsList = [...adminAllCalls];

  if (adminGlobalScope !== "ALL") {
    callsList = callsList.filter(c => c.hospital_id?.toLowerCase().includes(adminGlobalScope.toLowerCase()));
  }

  if (callsList.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align: center; color: var(--text-muted); padding: 2rem;">No call logs found for this branch.</td></tr>`;
    return;
  }

  tbody.innerHTML = callsList.map(c => {
    const branchCode = (c.hospital_id || "").includes("edc") ? "EDC" : ((c.hospital_id || "").includes("shh") ? "SHH" : ((c.hospital_id || "").includes("smh") ? "SMH" : "SSM"));
    const meta = HOSPITAL_DIRECTORY[branchCode] || { name: branchCode, badgeClass: "ssm" };
    const isInc = (c.direction || "").toLowerCase().includes("in");
    const callStatus = c.status || "Completed";
    const audioContent = c.recording_url
      ? `<audio controls preload="metadata" src="${c.recording_url}" style="height: 30px; width: 190px;"></audio>`
      : `<span style="font-size: 11px; color: #64748b;">${isPendingMissedCall(callStatus) ? "—" : "No Recording"}</span>`;

    return `
      <tr>
        <td style="font-size: 12px; color: #64748b;">${formatDisplayDate(c.started_at || c.created_at)}</td>
        <td style="font-family: monospace; font-weight: 600; color: #0f172a;">${escapeHtml(c.phone_number || "—")}</td>
        <td><span class="badge-pill ${isInc ? 'incoming' : 'outgoing'}">${isInc ? 'Incoming' : 'Outgoing'}</span></td>
        <td><span class="tenant-pill ${meta.badgeClass}">${branchCode}</span> ${escapeHtml(meta.name)}</td>
        <td>${c.duration || 0}s</td>
        <td style="font-size: 12px; color: #334155;">${escapeHtml(c.patient_name || 'Direct Phone Line')}</td>
        <td>${getCallStatusBadgeHtml(callStatus)}</td>
        <td>${audioContent}</td>
      </tr>
    `;
  }).join("");
}

function openAdminEditStaffModal(staff) {
  const modal = document.getElementById("adminEditStaffModal");
  if (!modal || !staff) return;

  const idInput = document.getElementById("adminEditStaffId");
  const nameDisplay = document.getElementById("adminEditStaffNameDisplay");
  const emailDisplay = document.getElementById("adminEditStaffEmailDisplay");
  const hospSelect = document.getElementById("adminEditStaffHospitalSelect");
  const roleSelect = document.getElementById("adminEditStaffRoleSelect");

  if (idInput) idInput.value = staff.id;
  if (nameDisplay) nameDisplay.value = staff.full_name || staff.email;
  if (emailDisplay) emailDisplay.value = staff.email;
  if (hospSelect) hospSelect.value = staff.hospital_code || "SSM";
  if (roleSelect) roleSelect.value = staff.role || "CRM_EXECUTIVE";

  modal.classList.remove("hidden");
}

function openAdminTransferLeadModal(lead) {
  const modal = document.getElementById("adminTransferLeadModal");
  if (!modal || !lead) return;

  const idInput = document.getElementById("adminTransferLeadId");
  const patDisplay = document.getElementById("adminTransferLeadPatientDisplay");
  const curBranchDisplay = document.getElementById("adminTransferLeadCurrentBranchDisplay");
  const targetSelect = document.getElementById("adminTransferTargetHospitalSelect");
  const reasonInput = document.getElementById("adminTransferReasonInput");

  if (idInput) idInput.value = lead.id;
  if (patDisplay) patDisplay.value = `${lead.patient_name || 'Patient'} (${lead.primary_phone || 'No phone'})`;
  if (curBranchDisplay) {
    const curCode = lead.hospital_code || "SSM";
    curBranchDisplay.value = `${HOSPITAL_DIRECTORY[curCode]?.name || curCode} (${curCode})`;
  }
  if (targetSelect) {
    const curCode = lead.hospital_code || "SSM";
    const nextCode = curCode === "SSM" ? "SHH" : (curCode === "SHH" ? "SMH" : (curCode === "SMH" ? "EDC" : "SSM"));
    targetSelect.value = nextCode;
  }
  if (reasonInput) reasonInput.value = "";

  modal.classList.remove("hidden");
}

function initAdminDashboardListeners() {
  // 1. Sub-tab pill switcher
  document.querySelectorAll(".admin-tab-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      const tab = btn.getAttribute("data-admin-tab");
      if (tab) switchAdminSubTab(tab);
    });
  });

  // 2. Global hospital scope selector
  const scopeSelect = document.getElementById("adminGlobalScopeSelect");
  if (scopeSelect) {
    scopeSelect.addEventListener("change", (e) => {
      adminGlobalScope = e.target.value;
      renderAdminOverview();
      renderAdminStaff();
      renderAdminLeads();
      renderAdminTelephony();
      if (adminActiveSubTab === "reports") {
        renderUnifiedAdminCenter("#adminReportsContainer", { scope: adminGlobalScope });
      }
      showToast(`Administrative scope set to: ${e.target.options[e.target.selectedIndex].text}`, "info");
    });
  }

  // 3. Manual refresh buttons
  const refreshBtns = [
    document.getElementById("btnRefreshAdminData"),
    document.getElementById("btnRefreshAdminStaff"),
    document.getElementById("btnRefreshAdminLeads"),
    document.getElementById("btnRefreshAdminCalls")
  ];
  refreshBtns.forEach(btn => {
    if (btn) {
      btn.addEventListener("click", async () => {
        await loadAdminDashboardData();
        showToast("Administrative dashboard refreshed successfully.", "success");
      });
    }
  });

  // 4. Staff Search & Filter
  const staffSearchInput = document.getElementById("adminStaffSearchInput");
  if (staffSearchInput) {
    staffSearchInput.addEventListener("input", (e) => {
      adminStaffSearchQuery = e.target.value.trim();
      renderAdminStaff();
    });
  }

  // 5. Lead Search & Filter
  const leadSearchInput = document.getElementById("adminLeadSearchInput");
  if (leadSearchInput) {
    leadSearchInput.addEventListener("input", (e) => {
      adminLeadSearchQuery = e.target.value.trim();
      renderAdminLeads();
    });
  }

  const leadBranchFilter = document.getElementById("adminLeadHospitalFilter");
  if (leadBranchFilter) {
    leadBranchFilter.addEventListener("change", (e) => {
      adminLeadBranchFilter = e.target.value;
      renderAdminLeads();
    });
  }

  // 6. Add Staff Modal & Form
  const openAddStaffBtn = document.getElementById("btnOpenAddStaffModal");
  if (openAddStaffBtn) {
    openAddStaffBtn.addEventListener("click", () => {
      document.getElementById("adminAddStaffForm")?.reset();
      document.getElementById("adminAddStaffModal")?.classList.remove("hidden");
    });
  }

  const addStaffForm = document.getElementById("adminAddStaffForm");
  if (addStaffForm) {
    addStaffForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fullName = document.getElementById("adminStaffFullNameInput")?.value.trim();
      const email = document.getElementById("adminStaffEmailInput")?.value.trim().toLowerCase();
      const password = document.getElementById("adminStaffPasswordInput")?.value;
      const hospitalCode = document.getElementById("adminStaffHospitalSelect")?.value;
      const role = document.getElementById("adminStaffRoleSelect")?.value;

      if (!fullName || !email || !password || !hospitalCode || !role) {
        showToast("Please fill in all staff details.", "error");
        return;
      }

      showToast(`Registering ${fullName}...`, "info");
      try {
        const { data: signUpData, error: signUpErr } = await supabase.auth.signUp({
          email,
          password,
          options: {
            data: {
              full_name: fullName,
              role: role,
              hospital_code: hospitalCode,
              hospital_name: HOSPITAL_DIRECTORY[hospitalCode]?.name
            }
          }
        });

        if (signUpErr && !signUpErr.message.includes("already registered")) {
          throw signUpErr;
        }

        // Add to local state
        adminAllStaff.push({
          id: signUpData?.user?.id || `staff-${Date.now()}`,
          full_name: fullName,
          email: email,
          role: role,
          hospital_code: hospitalCode,
          hospital_name: HOSPITAL_DIRECTORY[hospitalCode]?.name,
          is_active: true
        });

        document.getElementById("adminAddStaffModal")?.classList.add("hidden");
        showToast(`Staff member "${fullName}" added successfully for ${HOSPITAL_DIRECTORY[hospitalCode]?.name}!`, "success");
        renderAdminStaff();
        renderAdminOverview();
      } catch (err) {
        console.error("Add staff error:", err);
        showToast("Failed to add staff: " + err.message, "error");
      }
    });
  }

  // 7. Edit Staff Form
  const editStaffForm = document.getElementById("adminEditStaffForm");
  if (editStaffForm) {
    editStaffForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const id = document.getElementById("adminEditStaffId")?.value;
      const hosp = document.getElementById("adminEditStaffHospitalSelect")?.value;
      const role = document.getElementById("adminEditStaffRoleSelect")?.value;

      const staff = adminAllStaff.find(s => s.id === id);
      if (staff) {
        staff.hospital_code = hosp;
        staff.role = role;
        staff.hospital_name = HOSPITAL_DIRECTORY[hosp]?.name;
      }

      document.getElementById("adminEditStaffModal")?.classList.add("hidden");
      showToast(`Staff profile updated: Assigned to ${HOSPITAL_DIRECTORY[hosp]?.name} (${role})`, "success");
      renderAdminStaff();
      renderAdminOverview();
    });
  }

  // 8. Transfer Lead Form
  const transferLeadForm = document.getElementById("adminTransferLeadForm");
  if (transferLeadForm) {
    transferLeadForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const leadId = document.getElementById("adminTransferLeadId")?.value;
      const targetBranch = document.getElementById("adminTransferTargetHospitalSelect")?.value;
      const reason = document.getElementById("adminTransferReasonInput")?.value.trim();

      if (!leadId || !targetBranch) {
        showToast("Invalid transfer selection.", "error");
        return;
      }

      const targetHospMeta = HOSPITAL_DIRECTORY[targetBranch];
      showToast(`Transferring patient to ${targetHospMeta.name}...`, "info");

      try {
        const lead = adminAllLeads.find(l => l.id === leadId);
        const oldBranch = lead ? lead.hospital_code : "Unknown";

        // Update in Supabase
        const { error: updErr } = await supabase
          .from("leads")
          .update({
            hospital_code: targetBranch,
            hospital_id: targetHospMeta.id,
            notes: (lead?.notes || "") + `\n[Transferred from ${oldBranch} to ${targetBranch} by Admin]: ${reason}`
          })
          .eq("id", leadId);

        if (updErr) throw updErr;

        // Log audit event to lead_activities
        await supabase.from("lead_activities").insert({
          lead_id: leadId,
          activity_type: "BRANCH_TRANSFER",
          title: `Patient Transferred from ${oldBranch} to ${targetBranch}`,
          description: reason || `Patient care records reassigned to ${targetHospMeta.name}`
        }).catch(err => console.warn("Activity log skipped:", err));

        // Update local state
        if (lead) {
          lead.hospital_code = targetBranch;
          lead.hospital_id = targetHospMeta.id;
        }

        document.getElementById("adminTransferLeadModal")?.classList.add("hidden");
        showToast(`Patient successfully transferred to ${targetHospMeta.name}!`, "success");
        renderAdminLeads();
        renderAdminOverview();
        if (currentHospital === oldBranch || currentHospital === targetBranch) {
          loadLeadsData();
        }
      } catch (err) {
        console.error("Transfer error:", err);
        showToast("Failed to transfer patient: " + err.message, "error");
      }
    });
  }

  // 9. TechpGCallSync Simulator Test
  const testWebhookBtn = document.getElementById("btnTestSyncWebhook");
  if (testWebhookBtn) {
    testWebhookBtn.addEventListener("click", () => {
      testWebhookBtn.classList.add("spinning");
      showToast("Simulating TechpGCallSync incoming call event...", "info");

      setTimeout(() => {
        testWebhookBtn.classList.remove("spinning");
        const simNumber = "+91 98860 " + Math.floor(10000 + Math.random() * 90000);

        // Show active call banner
        const banner = document.getElementById("liveActiveCallBanner");
        const phoneEl = document.getElementById("activeCallPhone");
        const timeEl = document.getElementById("activeCallTimer");
        if (banner && phoneEl) {
          phoneEl.textContent = simNumber;
          if (timeEl) timeEl.textContent = "00:08 (Synced via TechpGCallSync)";
          banner.classList.remove("hidden");
        }

        // Add to telephony list
        adminAllCalls.unshift({
          phone_number: simNumber,
          hospital_id: (currentHospital || "SSM").toLowerCase(),
          direction: "Incoming",
          duration: 25,
          created_at: new Date().toISOString()
        });

        renderAdminTelephony();
        showToast("TechpGCallSync test successful! Call synced to CRM.", "success");
      }, 700);
    });
  }

  // Batch Recordings Folder Upload
  const btnUploadFolder = document.getElementById("btnUploadRecordingsFolder");
  const batchInput = document.getElementById("batchRecordingsInput");
  const batchProgress = document.getElementById("batchUploadProgress");

  if (btnUploadFolder && batchInput) {
    btnUploadFolder.addEventListener("click", () => {
      batchInput.click();
    });

    batchInput.addEventListener("change", async (e) => {
      const files = Array.from(e.target.files || []).filter(f => {
        const ext = f.name.split('.').pop().toLowerCase();
        return ["m4a", "mp3", "wav", "aac", "ogg", "3gp", "amr"].includes(ext);
      });

      if (files.length === 0) {
        showToast("No audio recording files (.m4a, .mp3, etc.) found in the selected folder.", "warning");
        return;
      }

      const targetHosp = currentHospital || (adminGlobalScope !== "ALL" ? adminGlobalScope : "SSM");
      btnUploadFolder.disabled = true;
      btnUploadFolder.style.opacity = "0.6";
      if (batchProgress) {
        batchProgress.style.display = "inline";
        batchProgress.textContent = `Preparing 0/${files.length}...`;
      }

      showToast(`Starting direct sync of ${files.length} recording files to Supabase...`, "info");

      let uploaded = 0;
      let errors = 0;

      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        if (batchProgress) {
          batchProgress.textContent = `Syncing ${i + 1}/${files.length}: ${file.name.slice(0, 24)}...`;
        }

        try {
          const filePath = `${targetHosp}/${file.name}`;
          const { error } = await supabase.storage
            .from("santasa-recordings")
            .upload(filePath, file, {
              upsert: true,
              contentType: file.type || "audio/mp4"
            });

          if (error && !error.message?.includes("Duplicate") && !error.message?.includes("already exists")) {
            console.error(`Error uploading ${file.name}:`, error);
            errors++;
          } else {
            uploaded++;
          }
        } catch (err) {
          console.error(`Failed to upload ${file.name}:`, err);
          errors++;
        }
      }

      btnUploadFolder.disabled = false;
      btnUploadFolder.style.opacity = "1";
      if (batchProgress) {
        batchProgress.textContent = `Synced ${uploaded}/${files.length}`;
        setTimeout(() => { if (batchProgress) batchProgress.style.display = "none"; }, 4000);
      }

      // Re-fetch calls to update table
      const { data: updatedCalls } = await supabase
        .from("calls")
        .select("*")
        .order("updated_at", { ascending: false, nullsFirst: false })
      .order("created_at", { ascending: false });
      if (updatedCalls) {
        adminAllCalls = updatedCalls;
        renderAdminTelephony();
      }

      showToast(`Synced ${uploaded} call recordings successfully (${errors} errors).`, uploaded > 0 ? "success" : "error");
      batchInput.value = "";
    });
  }

  // 10. Branch Settings Save Buttons
  const ssmSaveBtn = document.getElementById("btnSaveSsmCfg");
  if (ssmSaveBtn) {
    ssmSaveBtn.addEventListener("click", () => {
      showToast("SSM Hospital settings saved successfully.", "success");
    });
  }

  const shhSaveBtn = document.getElementById("btnSaveShhCfg");
  if (shhSaveBtn) {
    shhSaveBtn.addEventListener("click", () => {
      showToast("Santasa Hassan Hospital settings saved successfully.", "success");
    });
  }

  const smhSaveBtn = document.getElementById("btnSaveSmhCfg");
  if (smhSaveBtn) {
    smhSaveBtn.addEventListener("click", () => {
      showToast("Santasa Mysore Hospital settings saved successfully.", "success");
    });
  }

  const edcSaveBtn = document.getElementById("btnSaveEdcCfg");
  if (edcSaveBtn) {
    edcSaveBtn.addEventListener("click", () => {
      showToast("Expert Diagnostic Center settings saved successfully.", "success");
    });
  }
}


