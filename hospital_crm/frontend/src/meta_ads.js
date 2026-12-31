// ============================================================================
// Santasa CRM — Meta Ads Lead Manager, Importer & Performance Scorecard
// Strictly scoped to Santasa branches (SMH & SHH). Never touches SSM or EDC.
// ============================================================================
import { supabase } from "./supabase.js";
import {
  SANTASA_BRAND,
  buildSectionWhatsAppMessage,
  getWaSendMeta,
  recordWaSend,
  buildWaUrl,
} from "./santasa_wa_templates.js";

const PAGE_SIZE = 50;

const _metaState = {
  branchFilter: "ALL", // ALL | SMH | SHH
  tab: null, // today | followup | not_answering | busy | unreachable | converted | not_interested | all
  tabInitKey: null,
  monthFilter: "ALL", // ALL | YYYY-MM
  cityFilter: "ALL",
  telecallerFilter: "ALL",
  recordedOnly: false,
  sort: "followup_soon", // followup_soon | newest | oldest | name_asc | most_calls
  search: "",
  visibleLimit: PAGE_SIZE,
  showImporter: false,
  showReports: true,
  drawerLeadId: null,
  waScenario: "appt_booked",
  waDateTime: "",
  waMessage: "",
  questionsLeadId: null,
};

const RECOVERABLE_BUCKETS = new Set(["interested", "taken_time", "busy", "not_answering"]);

const SANTASA_QUESTIONS = [
  {
    key: "age",
    en: "1. Age (Self & Spouse)",
    kn: "ನಿಮ್ಮ ವಯಸ್ಸು ಎಷ್ಟು? ಮತ್ತು ನಿಮ್ಮ ಪತಿ/ಪತ್ನಿಯ ವಯಸ್ಸು ಎಷ್ಟು?",
    placeholder: "e.g., Wife 29 / Husband 33",
  },
  {
    key: "married",
    en: "2. Years Married",
    kn: "ಮದುವೆಯಾಗಿ ಎಷ್ಟು ವರ್ಷ ಆಯಿತು?",
    placeholder: "e.g., 4 years",
  },
  {
    key: "trying",
    en: "3. Trying for Baby (Yrs)",
    kn: "ಮಗುಗಾಗಿ ಎಷ್ಟು ವರ್ಷದಿಂದ ಪ್ರಯತ್ನ ಮಾಡುತ್ತಿದ್ದೀರಿ?",
    placeholder: "e.g., 2.5 years",
  },
  {
    key: "doctors",
    en: "4. Previous Doctors Visited",
    kn: "ಮೊದಲು ಯಾವ ವೈದ್ಯರನ್ನು ಭೇಟಿ ಮಾಡಿದ್ದೀರಾ?",
    placeholder: "e.g., Local gynecologist / clinic",
  },
  {
    key: "tests",
    en: "5. Tests / Scans Done",
    kn: "ಯಾವ ಪರೀಕ್ಷೆಗಳನ್ನು ಮಾಡಿಸಿದ್ದೀರಾ?",
    placeholder: "e.g., AMH, TVS scan, Semen analysis",
  },
  {
    key: "iui_ivf",
    en: "6. Previous IUI / IVF",
    kn: "IUI ಅಥವಾ IVF ಮಾಡಿಸಿದ್ದೀರಾ?",
    placeholder: "e.g., 2 IUI failed / None",
  },
  {
    key: "issues",
    en: "7. Diagnosed Issues",
    kn: "ವೈದ್ಯರು ಯಾವುದೇ ಸಮಸ್ಯೆ ಇದೆ ಎಂದು ಹೇಳಿದ್ದಾರೆಯೇ?",
    placeholder: "e.g., PCOS, tubal block, low count",
  },
];

const WA_SCENARIOS = [
  { id: "appt_booked", label: "Appointment Booked" },
  { id: "confirmed", label: "Confirmed / Will Come" },
  { id: "followup", label: "Follow-up Reminder" },
  { id: "taken_time", label: "Taken Time — Ask Preferred Time" },
  { id: "not_answering", label: "Not Answering — Callback" },
  { id: "busy", label: "Busy — Ask When to Call" },
  { id: "unreachable", label: "Unreachable — Share Alt Number" },
  { id: "not_interested", label: "Not Interested — Hopeful Re-engagement" },
];

const QUICK_RESPONSES = [
  { id: "appt_booked", label: "📅 Appt Booked", status: "Appointment Booked", targetTab: "followup", remind: true, cls: "ma2-qr-blue" },
  { id: "converted", label: "✅ Converted", status: "Converted", targetTab: "converted", remind: false, cls: "ma2-qr-green" },
  { id: "followup", label: "🔁 Follow-up", status: "Interested", targetTab: "followup", remind: true, cls: "ma2-qr-indigo" },
  { id: "taken_time", label: "⏳ Taken Time", status: "Taken Time", targetTab: "followup", remind: true, cls: "ma2-qr-amber" },
  { id: "not_answering", label: "📵 Not Answering", status: "Not Answering", targetTab: "not_answering", remind: false, cls: "ma2-qr-orange" },
  { id: "busy", label: "📞 Busy", status: "Busy", targetTab: "busy", remind: false, cls: "ma2-qr-slate" },
  { id: "unreachable", label: "📴 Unreachable", status: "Unreachable", targetTab: "unreachable", remind: false, cls: "ma2-qr-purple" },
  { id: "not_interested", label: "❌ Not Interested", status: "Not Interested", targetTab: "not_interested", remind: false, cls: "ma2-qr-red" },
];

export async function fetchAllSantasaLeads(forcedBranch = null) {
  const all = [];
  const pageSize = 1000;
  for (let offset = 0; offset < 10000; offset += pageSize) {
    let q = supabase
      .from("leads")
      .select("*")
      .order("updated_at", { ascending: false, nullsFirst: false })
      .order("created_at", { ascending: false })
      .range(offset, offset + pageSize - 1);
    if (forcedBranch === "SMH" || forcedBranch === "SHH") {
      q = q.eq("hospital_code", forcedBranch);
    } else {
      q = q.in("hospital_code", ["SMH", "SHH"]);
    }
    const { data, error } = await q;
    if (error || !Array.isArray(data) || data.length === 0) break;
    all.push(...data);
    if (data.length < pageSize) break;
  }
  return all;
}

export function classifyLeadBucket(l) {
  const st = String(l?.lead_status || "").toLowerCase().trim();
  const cv = String(l?.conversion_status || "").toLowerCase().trim();
  if (
    st.includes("convert") ||
    st.includes("ongoing") ||
    st.includes("surgery done") ||
    cv.includes("done by") ||
    (cv && !["no", "none", "pending", "0", "false"].includes(cv))
  ) {
    return "converted";
  }
  if (st.includes("not int") || st.includes("not inter") || st.includes("no int")) return "not_interested";
  if (st.includes("intrest") || st.includes("interest") || st.includes("appointment") || st.includes("appt") || st.includes("booked")) return "interested";
  if (st.includes("taken") || st.includes("time")) return "taken_time";
  if (st.includes("busy") || st.includes("later") || st.includes("call back") || st.includes("callback")) return "busy";
  if (st.includes("not ans") || st.includes("not rec") || st.includes("no ans") || st.includes("ringing") || st.includes("unans") || st.includes("not conn")) return "not_answering";
  if (
    st.includes("switch") || st.includes("swiff") || st.includes("swich") ||
    st.includes("out of") || st.includes("serive") || st.includes("service") ||
    st.includes("no incoming") || st.includes("wrong") || st.includes("invaild") ||
    st.includes("invalid") || st.includes("unreachable") || st.includes("not reach")
  ) {
    return "unreachable";
  }
  return "pending";
}

function localDateKey(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function todayKey() {
  return localDateKey(new Date().toISOString());
}

function tomorrowKey() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return localDateKey(d.toISOString());
}

function getFollowupDueBadge(iso) {
  const fKey = localDateKey(iso);
  if (!fKey) return null;
  const tKey = todayKey();
  const tmKey = tomorrowKey();
  if (fKey === tmKey) return { label: "Tomorrow", cls: "ma2-due-tomorrow" };
  if (fKey === tKey) return { label: "Due Today", cls: "ma2-due-today" };
  if (fKey < tKey) return { label: "Overdue", cls: "ma2-due-overdue" };
  return null;
}

function isTodayLead(l) {
  return localDateKey(l?.created_at) === todayKey();
}

function isFollowupSectionLead(l) {
  const b = classifyLeadBucket(l);
  if (b === "converted" || b === "not_interested" || b === "not_answering" || b === "busy" || b === "unreachable") {
    return false;
  }
  if (b === "interested" || b === "taken_time") return true;
  if (l?.next_followup_at) return true;
  return false;
}

function getSectionKeyForLead(l) {
  const b = classifyLeadBucket(l);
  if (b === "converted") return "converted";
  if (b === "not_interested") return "not_interested";
  if (b === "not_answering") return "not_answering";
  if (b === "busy") return "busy";
  if (b === "unreachable") return "unreachable";
  if (isFollowupSectionLead(l)) return "followup";
  if (isTodayLead(l)) return "today";
  return "pending";
}

function bucketLabel(b) {
  switch (b) {
    case "interested": return "Interested";
    case "taken_time": return "Taken Time";
    case "followup": return "Follow-up";
    case "not_answering": return "Not Answering";
    case "busy": return "Busy";
    case "unreachable": return "Unreachable";
    case "converted": return "Converted";
    case "not_interested": return "Not Interested";
    default: return "Pending";
  }
}

function bucketBadgeClass(b) {
  switch (b) {
    case "converted": return "ma2-b-green";
    case "interested":
    case "followup": return "ma2-b-blue";
    case "taken_time": return "ma2-b-amber";
    case "not_answering": return "ma2-b-orange";
    case "busy": return "ma2-b-slate";
    case "unreachable": return "ma2-b-purple";
    case "not_interested": return "ma2-b-red";
    default: return "ma2-b-gray";
  }
}

function normalizeTelecallerName(raw) {
  const s = String(raw || "").trim();
  if (!s) return "Unassigned";
  const low = s.toLowerCase();
  if (low.includes("/") || low.includes(",") || low.includes("&") || low.includes(" and ")) return "Shared / Team";
  if (low.includes("ashw") || low.includes("aswh")) return "Ashwini";
  if (low.includes("sneha") || low.includes("snha") || low.includes("sbeha") || low.includes("sneah")) return "Sneha";
  if (low.includes("sindhu") || low.includes("sinhu") || low.includes("sidhu")) return "Sindhu";
  if (low.includes("ranj")) return "Ranjitha";
  return s;
}

function getMonthKey(iso) {
  if (!iso) return "Unknown";
  const s = String(iso);
  return /^\d{4}-\d{2}/.test(s) ? s.slice(0, 7) : "Unknown";
}

function formatMonthLabel(ym) {
  if (!/^\d{4}-\d{2}$/.test(ym)) return ym;
  const [y, m] = ym.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("en-IN", { month: "short", year: "numeric" });
}

function extractConvBy(l) {
  const cv = String(l?.conversion_status || "").toLowerCase();
  const notes = String(l?.notes || "").toLowerCase();
  const hay = `${cv} ${notes}`;
  if (hay.includes("done by") || hay.includes("conversion by")) {
    if (hay.includes("ashw")) return "Ashwini";
    if (hay.includes("sneha") || hay.includes("snha") || hay.includes("sbeha") || hay.includes("sneah")) return "Sneha";
    if (hay.includes("sindhu") || hay.includes("sinhu")) return "Sindhu";
    if (hay.includes("ranj")) return "Ranjitha";
  }
  return null;
}

function truncateCityOptionLabel(city, cnt) {
  const s = String(city || "");
  const suffix = ` (${cnt})`;
  const full = `${s}${suffix}`;
  if (full.length <= 28) return full;
  const maxCity = Math.max(8, 27 - suffix.length);
  return `${s.slice(0, maxCity)}…${suffix}`;
}

function esc(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function core10(phone) {
  const d = String(phone || "").replace(/\D/g, "");
  return d.length >= 10 ? d.slice(-10) : d;
}

function parseFlexibleDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (m) {
    const [, dd, mm, yyyy, hh = "10", mi = "00"] = m;
    const d = new Date(`${yyyy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}T${hh.padStart(2, "0")}:${mi}:00`);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d2 = new Date(s);
  return Number.isNaN(d2.getTime()) ? null : d2.toISOString();
}

function formatShortDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
}

function formatShortDateTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

function formatCallDuration(sec) {
  const n = Math.max(0, Math.round(Number(sec || 0)));
  if (n >= 60) return `${Math.floor(n / 60)}m ${n % 60}s`;
  return `${n}s`;
}

function csvCell(v) {
  const s = String(v ?? "");
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function downloadCsv(filename, lines) {
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// Parse CSV or TSV (supports quoted cells and Excel paste)
function parseDelimitedText(text) {
  const raw = String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  if (!raw) return [];
  const firstLine = raw.split("\n")[0] || "";
  const delim = firstLine.includes("\t") ? "\t" : ",";

  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (ch === '"') {
      if (inQuotes && next === '"') {
        cell += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delim && !inQuotes) {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\n" && !inQuotes) {
      row.push(cell.trim());
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell.trim());
  if (row.some((c) => c !== "")) rows.push(row);
  if (rows.length < 2) return [];

  const headers = rows[0].map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ""));
  const findCol = (...aliases) => {
    for (const a of aliases) {
      const idx = headers.indexOf(a);
      if (idx >= 0) return idx;
    }
    return -1;
  };

  const idx = {
    leadId: findCol("leadid", "id", "metaleadid"),
    dateReceived: findCol("datereceived", "date", "createddate", "createdat"),
    patientName: findCol("patientname", "name", "fullname"),
    yearsOfMarriage: findCol("yearsofmarriage", "marriageyears", "marriedyears"),
    phone: findCol("phonenumber", "phone", "mobile", "contactnumber", "contact"),
    city: findCol("city", "location", "place"),
    age: findCol("age"),
    treatment: findCol("treatmentinterested", "treatment", "service"),
    leadStatus: findCol("leadstatus", "status"),
    consultationDate: findCol("consultationdate", "consultdate"),
    followupDate: findCol("followupdate", "followup"),
    nextAction: findCol("nextaction", "action"),
    patientResponse: findCol("patientresponce", "patientresponse", "response", "remarks"),
    telecallingName: findCol("telecallingname", "telecaller", "executive", "assignedto"),
    conversion: findCol("coversion", "conversion", "converted"),
  };

  return rows.slice(1).map((r) => {
    const get = (i) => (i >= 0 && i < r.length ? r[i].trim() : "");
    const ageNum = parseInt(get(idx.age), 10);
    return {
      p_external_lead_id: get(idx.leadId) || null,
      p_date_received: parseFlexibleDate(get(idx.dateReceived)),
      p_patient_name: get(idx.patientName) || null,
      p_years_of_marriage: get(idx.yearsOfMarriage) || null,
      p_phone: get(idx.phone),
      p_city: get(idx.city) || null,
      p_age: Number.isFinite(ageNum) && ageNum > 0 && ageNum < 120 ? ageNum : null,
      p_treatment: get(idx.treatment) || null,
      p_lead_status: get(idx.leadStatus) || null,
      p_consultation_date: parseFlexibleDate(get(idx.consultationDate)),
      p_followup_date: parseFlexibleDate(get(idx.followupDate)),
      p_next_action: get(idx.nextAction) || null,
      p_patient_response: get(idx.patientResponse) || null,
      p_telecalling_name: get(idx.telecallingName) || null,
      p_conversion: get(idx.conversion) || null,
    };
  }).filter((item) => item.p_phone && core10(item.p_phone).length === 10);
}

function isSantasaLead(l) {
  const code = String(l?.hospital_code || "").toUpperCase();
  return code === "SHH" || code === "SMH";
}

function isMetaLead(l) {
  const src = String(l?.lead_source || "").toLowerCase();
  return src.includes("meta") || src.includes("facebook") || src.includes("instagram") || Boolean(l?.external_lead_id);
}

function buildCallsMapByPhone(calls = []) {
  const map = new Map();
  calls.forEach((c) => {
    const p10 = core10(c.normalized_phone || c.phone_number);
    if (!p10) return;
    const h = String(
      c.hospital_code ||
      (String(c.hospital_id || "").includes("shh") ? "SHH" : String(c.hospital_id || "").includes("smh") ? "SMH" : "")
    ).toUpperCase();
    if (!h) return;
    const key = `${h}::${p10}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(c);
  });
  return map;
}

function getCallDirectionCounts(callList = []) {
  let incoming = 0;
  let outgoing = 0;
  for (const c of callList) {
    const d = String(c?.call_type || c?.direction || c?.type || "").toLowerCase();
    if (d.includes("in") || d.includes("miss") || d.includes("rej")) incoming++;
    else if (d.includes("out")) outgoing++;
  }
  return { total: callList.length, incoming, outgoing };
}

function extractIntakeLines(notes) {
  return String(notes || "")
    .split(/\r?\n/)
    .map((ln) => ln.trim())
    .filter((ln) => /^\[Intake\]/i.test(ln))
    .map((ln) => ln.replace(/^\[Intake\]\s*/i, "").trim())
    .filter(Boolean);
}

function getCallDirectionShort(c) {
  const d = String(c?.call_type || c?.direction || c?.type || "").toLowerCase();
  if (d.includes("in") || d.includes("miss") || d.includes("rej")) return "In";
  if (d.includes("out")) return "Out";
  return "Call";
}

function getCallAttemptTimeline(callList = []) {
  const sorted = (callList || [])
    .filter((c) => c && (c.started_at || c.created_at || c.updated_at))
    .slice()
    .sort((a, b) => {
      const ta = new Date(a?.started_at || a?.created_at || a?.updated_at || 0).getTime();
      const tb = new Date(b?.started_at || b?.created_at || b?.updated_at || 0).getTime();
      return (Number.isNaN(ta) ? 0 : ta) - (Number.isNaN(tb) ? 0 : tb);
    });
  if (sorted.length === 0) {
    return { count: 0, attempts: [], latest: null };
  }
  const fmtEntry = (label, c) => {
    const raw = c?.started_at || c?.created_at || c?.updated_at;
    const when = formatShortDateTime(raw);
    const dir = getCallDirectionShort(c);
    const dur = formatCallDuration(c?.duration);
    return { label, when, dir, dur, text: `${label}: ${when} (${dir}, ${dur})` };
  };
  const ordinals = ["1st Contact", "2nd Contact", "3rd Contact"];
  const attempts = sorted.slice(0, 3).map((c, idx) => fmtEntry(ordinals[idx], c));
  const latest = sorted.length > 3 ? fmtEntry("Latest", sorted[sorted.length - 1]) : null;
  return { count: sorted.length, attempts, latest };
}

function renderContactTimelineHtml(callList, compact = false) {
  const tl = getCallAttemptTimeline(callList);
  if (tl.count === 0) {
    return `<div class="ma2-timeline${compact ? " ma2-tl-compact" : ""}"><span class="ma2-tl-empty">🕒 Not contacted yet</span></div>`;
  }
  const items = tl.latest ? [...tl.attempts, tl.latest] : tl.attempts;
  return `
    <div class="ma2-timeline${compact ? " ma2-tl-compact" : ""}">
      ${items.map((a) => `
        <span class="ma2-tl-chip${a.label === "Latest" ? " ma2-tl-latest" : ""}">
          <strong>${esc(a.label)}:</strong> ${esc(a.when)} (${esc(a.dir)}, ${esc(a.dur)})
        </span>
      `).join("")}
    </div>
  `;
}

function renderWorkbookDetailsHtml(lead, compact = false) {
  const clip = (val, max = 120) => {
    const s = String(val || "").trim();
    if (!s) return "—";
    if (!compact || s.length <= max) return s;
    return `${s.slice(0, max)}…`;
  };
  const intakeText = extractIntakeLines(lead?.notes).join(" | ");
  const telecallerRaw = lead?.telecalling_name || lead?.assigned_to_email || "";
  const telecaller = telecallerRaw ? normalizeTelecallerName(telecallerRaw) : "—";
  const fields = [
    { k: "Lead ID", v: lead?.external_lead_id || "—" },
    { k: "Lead Generated", v: lead?.created_at ? formatShortDateTime(lead.created_at) : "—" },
    { k: "Location / City", v: lead?.city || "—" },
    { k: "Age", v: lead?.age ? `${lead.age} yrs` : "—" },
    { k: "Years Married", v: lead?.years_of_marriage || "—" },
    { k: "Treatment Interested", v: lead?.treatment || "—" },
    { k: "Telecaller", v: telecaller },
    { k: "Conversion Status", v: lead?.conversion_status || "—" },
    { k: "Consultation Date", v: lead?.consultation_date ? formatShortDate(lead.consultation_date) : "—" },
    { k: "Follow-up Date", v: lead?.next_followup_at ? formatShortDate(lead.next_followup_at) : "—" },
    { k: "Next Action", v: clip(lead?.next_action, 90), raw: lead?.next_action || "", wide: !compact },
    { k: "Patient Response", v: clip(lead?.patient_response, 140), raw: lead?.patient_response || "", wide: true },
    { k: "Clinical Intake", v: clip(intakeText, 160), raw: intakeText, wide: true },
  ];
  return `
    <div class="ma2-wb-grid${compact ? " ma2-wb-compact" : ""}">
      ${fields.map((f) => `
        <div class="ma2-wb-item${f.wide ? " ma2-wb-wide" : ""}">
          <span class="ma2-wb-k">${esc(f.k)}</span>
          <span class="ma2-wb-v"${f.raw && f.raw !== f.v ? ` title="${esc(f.raw)}"` : ""}>${esc(f.v)}</span>
        </div>
      `).join("")}
    </div>
  `;
}

function getCallHistorySummary(callList = []) {
  const dir = getCallDirectionCounts(callList);
  const sorted = (callList || [])
    .slice()
    .sort((a, b) => {
      const ta = new Date(a?.started_at || a?.created_at || a?.updated_at || 0).getTime();
      const tb = new Date(b?.started_at || b?.created_at || b?.updated_at || 0).getTime();
      return (Number.isNaN(tb) ? 0 : tb) - (Number.isNaN(ta) ? 0 : ta);
    });
  const lastCallIso = sorted[0]?.started_at || sorted[0]?.created_at || sorted[0]?.updated_at || null;
  const recentDates = [];
  const seen = new Set();
  for (const c of sorted) {
    const raw = c?.started_at || c?.created_at || c?.updated_at;
    if (!raw) continue;
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) continue;
    const key = localDateKey(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    recentDates.push(d.toLocaleDateString("en-IN", { day: "2-digit", month: "short" }));
    if (recentDates.length >= 5) break;
  }
  return {
    ...dir,
    lastCallIso,
    recentDates,
    recentDatesText: recentDates.join(", "),
  };
}

function parseRescheduleCount(notes) {
  const m = String(notes || "").match(/\[Rescheduled:\s*(\d+)\]/i);
  return m ? parseInt(m[1], 10) : 0;
}

function incrementRescheduledInNotes(existingNotes) {
  const nextCount = parseRescheduleCount(existingNotes) + 1;
  const tag = `[Rescheduled: ${nextCount}]`;
  const lines = String(existingNotes || "")
    .split(/\r?\n/)
    .filter((ln) => !/^\s*\[Rescheduled:\s*\d+\]\s*$/i.test(ln));
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  lines.push(tag);
  return { notes: lines.join("\n").trim(), count: nextCount };
}

function extendFollowupDateIso(existingIso, addDays) {
  const base = new Date();
  base.setHours(10, 0, 0, 0);
  if (existingIso) {
    const parsed = new Date(existingIso);
    if (!Number.isNaN(parsed.getTime())) {
      const parsedDay = new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate(), 10, 0, 0, 0);
      if (parsedDay.getTime() > base.getTime()) {
        base.setTime(parsedDay.getTime());
      }
    }
  }
  base.setDate(base.getDate() + addDays);
  return base.toISOString();
}

function computePreDateReminderIso(dateInputOrIso) {
  if (!dateInputOrIso) {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(10, 0, 0, 0);
    return tomorrow.toISOString();
  }
  let target;
  const s = String(dateInputOrIso).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split("-").map(Number);
    target = new Date(y, m - 1, d, 10, 0, 0, 0);
  } else {
    const parsed = new Date(s);
    if (Number.isNaN(parsed.getTime())) {
      const tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      tomorrow.setHours(10, 0, 0, 0);
      return tomorrow.toISOString();
    }
    target = new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate(), 10, 0, 0, 0);
  }
  const now = new Date();
  const todayMid = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  const targetMid = new Date(target.getFullYear(), target.getMonth(), target.getDate(), 0, 0, 0, 0);
  const diffDays = Math.round((targetMid.getTime() - todayMid.getTime()) / 86400000);
  if (diffDays >= 2) {
    target.setDate(target.getDate() - 1);
  }
  target.setHours(10, 0, 0, 0);
  return target.toISOString();
}

function resolveWaSectionForLead(l, activeTab) {
  const b = classifyLeadBucket(l);
  if (b === "taken_time") return "taken_time";
  if (activeTab && activeTab !== "all" && activeTab !== "followup") return activeTab;
  const sec = getSectionKeyForLead(l);
  return sec === "pending" ? "today" : sec;
}

function isPlayableRecordingUrl(url) {
  const s = String(url || "").trim().toLowerCase();
  return s.startsWith("http://") || s.startsWith("https://");
}

function getPlayableRecordings(callList = []) {
  const sorted = callList
    .filter((c) => isPlayableRecordingUrl(c?.recording_url))
    .slice()
    .sort((a, b) => {
      const ta = new Date(a?.started_at || a?.created_at || a?.updated_at || 0).getTime();
      const tb = new Date(b?.started_at || b?.created_at || b?.updated_at || 0).getTime();
      return (Number.isNaN(tb) ? 0 : tb) - (Number.isNaN(ta) ? 0 : ta);
    });
  const seen = new Set();
  const deduped = [];
  for (const c of sorted) {
    const exactUrl = String(c.recording_url).trim();
    if (seen.has(exactUrl)) continue;
    seen.add(exactUrl);
    deduped.push(c);
  }
  return deduped;
}

// Parse & update [Intake] line in lead.notes without wiping other notes
function parseIntakeFromNotes(notes) {
  const out = {};
  const lines = String(notes || "").split(/\r?\n/);
  const intakeLine = lines.find((ln) => ln.trim().startsWith("[Intake]"));
  if (!intakeLine) return out;
  const body = intakeLine.replace(/^\s*\[Intake\]\s*/, "");
  body.split("|").forEach((part) => {
    const idx = part.indexOf(":");
    if (idx <= 0) return;
    const k = part.slice(0, idx).trim().toLowerCase();
    const v = part.slice(idx + 1).trim();
    if (k.includes("age")) out.age = v;
    else if (k.includes("married")) out.married = v;
    else if (k.includes("trying")) out.trying = v;
    else if (k.includes("doctor")) out.doctors = v;
    else if (k.includes("test") || k.includes("scan")) out.tests = v;
    else if (k.includes("iui") || k.includes("ivf")) out.iui_ivf = v;
    else if (k.includes("diagnos") || k.includes("issue")) out.issues = v;
  });
  return out;
}

function mergeIntakeIntoNotes(existingNotes, answers) {
  const labelMap = {
    age: "Age",
    married: "Married",
    trying: "Trying",
    doctors: "Doctors",
    tests: "Tests",
    iui_ivf: "IUI/IVF",
    issues: "Diagnosed",
  };
  const parts = Object.keys(labelMap)
    .map((k) => {
      const val = String(answers[k] || "").trim().replace(/\|/g, "/");
      return val ? `${labelMap[k]}: ${val}` : "";
    })
    .filter(Boolean);
  const intakeLine = parts.length ? `[Intake] ${parts.join(" | ")}` : "";
  const lines = String(existingNotes || "")
    .split(/\r?\n/)
    .filter((ln) => !ln.trim().startsWith("[Intake]"));
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  if (intakeLine) lines.push(intakeLine);
  return lines.join("\n").trim();
}

function buildWhatsAppMessage(scenario, lead, dateTimeStr) {
  const sec = scenario === "not_answered" ? "not_answering" : (scenario || "followup");
  const fupStr = String(dateTimeStr || "").trim() || (lead?.next_followup_at ? formatShortDate(lead.next_followup_at) : (lead?.consultation_date ? formatShortDate(lead.consultation_date) : ""));
  return buildSectionWhatsAppMessage({
    section: sec,
    lead,
    followupDate: fupStr,
  });
}

async function upsertFollowupReminder(lead, statusLabel, dueIso = null, customNote = null) {
  if (!lead) return;
  try {
    const dueAt = computePreDateReminderIso(dueIso);
    const nowIso = new Date().toISOString();
    const hospCode = String(lead.hospital_code || "SMH").toUpperCase();
    const p10 = core10(lead.primary_phone || lead.normalized_phone);
    const notes = customNote || `Meta Lead (${statusLabel}) — follow up with ${lead.patient_name || "patient"}.`;

    if (lead.id) {
      const { data: existing } = await supabase
        .from("reminders")
        .select("id")
        .eq("lead_id", lead.id)
        .eq("reminder_type", "followup")
        .eq("status", "pending")
        .maybeSingle();
      if (existing?.id) {
        await supabase
          .from("reminders")
          .update({
            due_at: dueAt,
            patient_name: lead.patient_name || "Patient",
            phone_number: p10 || null,
            notes,
            updated_at: nowIso,
          })
          .eq("id", existing.id);
        return;
      }
    }

    await supabase.from("reminders").insert({
      hospital_id: lead.hospital_id || null,
      hospital_code: hospCode,
      lead_id: lead.id || null,
      phone_number: p10 || "Unknown",
      patient_name: lead.patient_name || "Patient",
      reminder_type: "followup",
      status: "pending",
      due_at: dueAt,
      notes,
      created_at: nowIso,
      updated_at: nowIso,
    });
  } catch (err) {
    console.warn("upsertFollowupReminder failed:", err);
  }
}

function ensureStyles() {
  if (typeof document === "undefined") return;
  if (document.getElementById("ma2Styles")) return;
  const style = document.createElement("style");
  style.id = "ma2Styles";
  style.textContent = `
    .ma2-wrap{display:flex;flex-direction:column;gap:20px;font-family:inherit;color:#0f172a;width:100%;max-width:100%;min-width:0;box-sizing:border-box;overflow-x:hidden}
    .ma2-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;width:100%;max-width:100%;min-width:0;box-sizing:border-box}
    .ma2-kpi{background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:16px 20px;min-width:0;box-sizing:border-box;box-shadow:0 4px 16px rgba(15,23,42,.05);transition:transform .15s,box-shadow .15s}
    .ma2-kpi:hover{transform:translateY(-1px);box-shadow:0 8px 24px rgba(15,23,42,.08)}
    .ma2-kpi-l{font-size:11.5px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:.06em}
    .ma2-kpi-v{font-size:28px;font-weight:800;margin-top:4px;color:#0f172a;line-height:1.15;font-variant-numeric:tabular-nums}
    .ma2-kpi-s{font-size:12px;color:#64748b;margin-top:4px;line-height:1.35}
    .ma2-green{color:#15803d}.ma2-blue{color:#1d4ed8}.ma2-amber{color:#b45309}.ma2-red{color:#b91c1c}
    .ma2-card{background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:20px 22px;box-shadow:0 4px 16px rgba(15,23,42,.06);width:100%;max-width:100%;min-width:0;box-sizing:border-box;overflow:hidden}
    .ma2-insights{display:grid;grid-template-columns:1fr 1fr;gap:14px;width:100%;max-width:100%;min-width:0;box-sizing:border-box}
    .ma2-ins-box{border-radius:14px;padding:14px 18px;font-size:13px;line-height:1.55;min-width:0;box-sizing:border-box;box-shadow:0 2px 10px rgba(15,23,42,.04)}
    .ma2-ins-do{background:#f0fdf4;border:1px solid #bbf7d0;color:#14532d}
    .ma2-ins-dont{background:#fef2f2;border:1px solid #fecaca;color:#7f1d1d}
    .ma2-ins-title{font-weight:700;font-size:13px;margin-bottom:6px}
    .ma2-ins-box ul{margin:0;padding-left:18px}
    .ma2-ins-box li{margin:3px 0}
    .ma2-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-width:0}
    .ma2-between{justify-content:space-between}
    .ma2-tabs{display:flex;gap:8px;flex-wrap:wrap;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:10px;box-shadow:0 4px 14px rgba(15,23,42,.05);width:100%;max-width:100%;min-width:0;box-sizing:border-box}
    .ma2-tab{border:1px solid transparent;background:#f8fafc;border-radius:12px;padding:9px 16px;min-height:40px;font-size:13.5px;font-weight:600;color:#334155;cursor:pointer;display:inline-flex;align-items:center;gap:8px;transition:background .15s,color .15s,box-shadow .15s,border-color .15s;max-width:100%;box-sizing:border-box}
    .ma2-tab:hover{background:#e2e8f0;color:#0f172a}
    .ma2-tab.active{background:linear-gradient(135deg,#0f172a 0%,#1e3a8a 100%);color:#fff;box-shadow:0 4px 12px rgba(15,23,42,.18);border-color:transparent}
    .ma2-tab-cnt{background:rgba(15,23,42,.08);padding:2px 8px;border-radius:999px;font-size:11.5px;font-weight:700;font-variant-numeric:tabular-nums}
    .ma2-tab.active .ma2-tab-cnt{background:rgba(255,255,255,.22);color:#fff}
    .ma2-filters{display:flex;gap:10px;align-items:center;flex-wrap:wrap;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:14px 16px;box-shadow:0 4px 16px rgba(15,23,42,.05);width:100%;max-width:100%;min-width:0;box-sizing:border-box}
    .ma2-filters select,.ma2-filters input{max-width:100%;min-width:0;box-sizing:border-box;text-overflow:ellipsis;overflow:hidden;white-space:nowrap;min-height:42px;font-size:13.5px}
    .ma2-input,.ma2-select,.ma2-textarea{border:1px solid #cbd5e1;border-radius:10px;padding:9px 12px;font-size:13.5px;background:#fff;color:#0f172a;outline:none;max-width:100%;min-width:0;box-sizing:border-box;transition:border-color .15s,box-shadow .15s}
    .ma2-input,.ma2-select{min-height:42px}
    .ma2-input:focus,.ma2-select:focus,.ma2-textarea:focus{border-color:#2563eb;box-shadow:0 0 0 3px rgba(37,99,235,.14)}
    .ma2-search-wrap{position:relative;flex:1 1 240px;min-width:0;max-width:100%;box-sizing:border-box}
    .ma2-search-wrap .ma2-input{width:100%;padding-right:34px;box-sizing:border-box}
    .ma2-search-clr{position:absolute;right:8px;top:50%;transform:translateY(-50%);border:none;background:transparent;color:#64748b;cursor:pointer;font-size:15px;padding:4px}
    .ma2-btn{border:1px solid #cbd5e1;background:#fff;color:#0f172a;border-radius:10px;padding:8px 14px;min-height:40px;font-size:13.5px;font-weight:600;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap;box-sizing:border-box;transition:background .15s,border-color .15s,transform .12s}
    .ma2-btn:hover{background:#f1f5f9;border-color:#94a3b8}
    .ma2-btn-primary{background:#1d4ed8;color:#fff;border-color:#1d4ed8}
    .ma2-btn-primary:hover{background:#1e40af;border-color:#1e40af}
    .ma2-btn-green{background:#15803d;color:#fff;border-color:#15803d}
    .ma2-btn-green:hover{background:#166534;border-color:#166534}
    .ma2-btn-wa{background:#16a34a;color:#fff;border-color:#16a34a}
    .ma2-btn-wa:hover{background:#15803d;border-color:#15803d}
    .ma2-btn-sm{padding:6px 12px;min-height:36px;font-size:12.5px}
    .ma2-branch-grp{display:inline-flex;border:1px solid #cbd5e1;border-radius:10px;overflow:hidden;max-width:100%;box-sizing:border-box;min-height:42px}
    .ma2-branch-btn{border:none;background:#fff;padding:8px 14px;min-height:40px;font-size:13px;font-weight:700;cursor:pointer;color:#475569;transition:.12s}
    .ma2-branch-btn:hover{background:#f1f5f9}
    .ma2-branch-btn.active{background:#0f172a;color:#fff}
    .ma2-list{display:grid;grid-template-columns:minmax(0,1fr);gap:18px;width:100%;max-width:100%;min-width:0;box-sizing:border-box}
    .ma2-lead{background:#fff;border:1px solid #e2e8f0;border-left:5px solid #94a3b8;border-radius:16px;padding:20px 22px;box-shadow:0 4px 16px rgba(15,23,42,.06);display:flex;flex-direction:column;gap:14px;width:100%;max-width:100%;min-width:0;box-sizing:border-box;overflow:hidden;transition:border-color .15s,box-shadow .15s}
    .ma2-lead:hover{border-top-color:#cbd5e1;border-right-color:#cbd5e1;border-bottom-color:#cbd5e1;box-shadow:0 8px 24px rgba(15,23,42,.09)}
    .ma2-lead.ma2-sec-today{border-left-color:#0284c7}
    .ma2-lead.ma2-sec-followup{border-left-color:#d97706}
    .ma2-lead.ma2-sec-not_answering{border-left-color:#7c3aed}
    .ma2-lead.ma2-sec-busy{border-left-color:#ea580c}
    .ma2-lead.ma2-sec-unreachable{border-left-color:#64748b}
    .ma2-lead.ma2-sec-converted{border-left-color:#16a34a}
    .ma2-lead.ma2-sec-not_interested{border-left-color:#dc2626}
    .ma2-lead-top{display:flex;justify-content:space-between;align-items:flex-start;gap:14px;flex-wrap:wrap;min-width:0;width:100%;box-sizing:border-box}
    .ma2-lead-top>div{min-width:0;max-width:100%}
    .ma2-lead-head{display:flex;flex-direction:column;gap:8px;min-width:0;flex:1 1 260px}
    .ma2-lead-title-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-width:0}
    .ma2-lead-name{font-size:18px;font-weight:700;color:#0f172a;cursor:pointer;background:none;border:none;padding:0;text-align:left;line-height:1.25;word-break:break-word;letter-spacing:-.01em}
    .ma2-lead-name:hover{color:#1d4ed8;text-decoration:underline}
    .ma2-lead-phone{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,"Liberation Mono",monospace;font-size:14.5px;font-weight:600;color:#334155;letter-spacing:.02em;font-variant-numeric:tabular-nums}
    .ma2-badges-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
    .ma2-card-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;width:100%;padding-top:4px;border-top:1px solid #f1f5f9}
    .ma2-card-actions .ma2-btn{min-height:40px;font-size:13.5px;font-weight:600;border-radius:10px;padding:8px 14px}
    .ma2-meta{font-size:12.5px;color:#475569;display:flex;gap:10px;flex-wrap:wrap;align-items:center;line-height:1.4}
    .ma2-badge{font-size:11px;font-weight:700;padding:3px 9px;border-radius:999px;white-space:nowrap;letter-spacing:.01em}
    .ma2-b-green{background:#dcfce7;color:#166534}.ma2-b-blue{background:#dbeafe;color:#1e40af}
    .ma2-b-amber{background:#fef3c7;color:#92400e}.ma2-b-orange{background:#ffedd5;color:#9a3412}
    .ma2-b-slate{background:#e2e8f0;color:#334155}.ma2-b-purple{background:#f3e8ff;color:#6b21a8}
    .ma2-b-red{background:#fee2e2;color:#991b1b}.ma2-b-gray{background:#f1f5f9;color:#475569}
    .ma2-calls-badge{background:#f0f9ff;border:1px solid #bae6fd;color:#0369a1;font-size:11.5px;font-weight:600;padding:3px 9px;border-radius:999px;white-space:nowrap}
    .ma2-wa-pill{background:#dcfce7;border:1px solid #86efac;color:#166534;font-size:11.5px;font-weight:700;padding:3px 9px;border-radius:999px;white-space:nowrap}
    .ma2-resched-pill{background:#fef3c7;border:1px solid #fde68a;color:#92400e;font-size:11.5px;font-weight:600;padding:3px 9px;border-radius:999px;white-space:nowrap}
    .ma2-key-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px 16px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:12px 16px;width:100%;max-width:100%;min-width:0;box-sizing:border-box}
    .ma2-key-item{display:flex;flex-direction:column;gap:2px;min-width:0}
    .ma2-key-k{font-size:10.5px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:.05em;line-height:1.2}
    .ma2-key-v{font-size:13.5px;font-weight:600;color:#0f172a;line-height:1.35;word-break:break-word}
    .ma2-summary-line{display:flex;flex-direction:column;gap:6px;padding:10px 14px;background:#fff;border:1px solid #f1f5f9;border-left:3px solid #cbd5e1;border-radius:10px;font-size:13px;color:#334155;line-height:1.45;min-width:0;word-break:break-word}
    .ma2-summary-row{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;min-width:0}
    .ma2-summary-lbl{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:#64748b;white-space:nowrap}
    .ma2-details{border:1px solid #e2e8f0;border-radius:12px;background:#f8fafc;overflow:hidden;min-width:0}
    .ma2-details>summary{list-style:none;cursor:pointer;padding:10px 14px;font-size:13px;font-weight:600;color:#334155;display:flex;align-items:center;justify-content:space-between;gap:8px;user-select:none;transition:background .15s,color .15s}
    .ma2-details>summary::-webkit-details-marker{display:none}
    .ma2-details>summary:hover{background:#f1f5f9;color:#0f172a}
    .ma2-details[open]>summary{background:#f1f5f9;border-bottom:1px solid #e2e8f0;color:#0f172a}
    .ma2-details-caret{display:inline-block;transition:transform .15s;font-size:12px;color:#64748b}
    .ma2-details[open]>summary .ma2-details-caret{transform:rotate(180deg)}
    .ma2-details-body{padding:14px;display:flex;flex-direction:column;gap:12px;background:#fff}
    .ma2-ext-grp{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 0 2px}
    .ma2-ext-lbl{font-size:12.5px;color:#64748b;font-weight:600;margin-right:2px}
    .ma2-ext-btn{border:1px solid #bfdbfe;background:#eff6ff;color:#1e40af;border-radius:8px;padding:6px 12px;min-height:34px;font-size:12.5px;font-weight:700;cursor:pointer;line-height:1.2;transition:background .12s,border-color .12s}
    .ma2-ext-btn:hover{background:#dbeafe;border-color:#93c5fd}
    .ma2-call-hist{font-size:12.5px;color:#475569;display:flex;gap:12px;flex-wrap:wrap;align-items:center}
    .ma2-timeline{display:flex;gap:8px;flex-wrap:wrap;align-items:center;min-width:0;max-width:100%}
    .ma2-tl-compact{margin-top:2px}
    .ma2-tl-chip{font-size:11.5px;background:#f8fafc;border:1px solid #e2e8f0;color:#334155;border-radius:8px;padding:4px 9px;line-height:1.35;max-width:100%;word-break:break-word}
    .ma2-tl-latest{background:#eff6ff;border-color:#bfdbfe;color:#1e40af}
    .ma2-tl-empty{font-size:12px;color:#94a3b8;font-style:italic;background:#f8fafc;border:1px dashed #cbd5e1;border-radius:8px;padding:4px 10px}
    .ma2-wb-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:12px 14px;width:100%;max-width:100%;min-width:0;box-sizing:border-box}
    .ma2-wb-compact{grid-template-columns:repeat(3,minmax(0,1fr));gap:8px 12px;padding:10px 12px}
    .ma2-wb-item{display:flex;flex-direction:column;gap:2px;min-width:0}
    .ma2-wb-wide{grid-column:1 / -1}
    .ma2-wb-k{font-size:10px;font-weight:700;color:#64748b;text-transform:uppercase;letter-spacing:.04em;line-height:1.2}
    .ma2-wb-v{font-size:12.5px;color:#0f172a;font-weight:500;line-height:1.4;word-break:break-word}
    .ma2-input-req{border-color:#dc2626!important;box-shadow:0 0 0 3px rgba(220,38,38,.18)!important;background:#fef2f2!important}
    .ma2-ni-banner{background:linear-gradient(90deg,#fff7ed 0%,#f0fdf4 100%);border:1px solid #fed7aa;border-radius:14px;padding:14px 16px;font-size:13px;color:#334155;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
    .ma2-ni-links{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
    .ma2-ni-links a{font-size:12.5px;font-weight:700;color:#1d4ed8;text-decoration:none;background:#fff;border:1px solid #cbd5e1;border-radius:999px;padding:5px 12px}
    .ma2-ni-links a:hover{background:#eff6ff;border-color:#93c5fd}
    .ma2-rem{font-size:12.5px;color:#334155;background:#f8fafc;border-left:3px solid #cbd5e1;padding:6px 10px;border-radius:6px}
    .ma2-audio-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap;font-size:12.5px;font-weight:600;color:#334155;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:10px 12px;box-sizing:border-box}
    .ma2-audio-row audio{height:34px;flex:1 1 220px;max-width:340px}
    .ma2-pager{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;font-size:13px;color:#475569;padding:4px 4px}
    .ma2-load-more-wrap{display:flex;flex-direction:column;align-items:center;gap:8px;padding:14px 0 8px}
    .ma2-load-more-btn{background:#0f172a;color:#fff;border:1px solid #0f172a;border-radius:12px;padding:11px 24px;min-height:44px;font-size:13.5px;font-weight:700;cursor:pointer;transition:background .15s,transform .12s}
    .ma2-load-more-btn:hover{background:#1e293b;border-color:#1e293b;transform:translateY(-1px)}
    .ma2-rec-toggle{display:inline-flex;align-items:center;gap:8px;border:1px solid #cbd5e1;background:#fff;color:#334155;border-radius:10px;padding:8px 14px;min-height:42px;font-size:13.5px;font-weight:600;cursor:pointer;user-select:none;white-space:nowrap;transition:.12s;box-sizing:border-box}
    .ma2-rec-toggle:hover{background:#f1f5f9}
    .ma2-rec-toggle.active{background:#0f172a;color:#fff;border-color:#0f172a}
    .ma2-rec-toggle input{margin:0;cursor:pointer;accent-color:#16a34a;width:16px;height:16px}
    .ma2-due-tomorrow{background:#dbeafe;color:#1d4ed8;border:1px solid #93c5fd}
    .ma2-due-today{background:#fef3c7;color:#b45309;border:1px solid #fcd34d}
    .ma2-due-overdue{background:#fee2e2;color:#b91c1c;border:1px solid #fca5a5}
    .ma2-grid-2{display:grid;grid-template-columns:1.25fr 1fr;gap:14px}
    .ma2-tbl-wrap{overflow-x:auto}
    .ma2-tbl{width:100%;border-collapse:collapse;font-size:12.5px}
    .ma2-tbl th{text-align:left;padding:8px 10px;background:#f8fafc;border-bottom:1px solid #e2e8f0;color:#475569;font-weight:700;white-space:nowrap}
    .ma2-tbl td{padding:8px 10px;border-bottom:1px solid #f1f5f9;color:#0f172a;white-space:nowrap}
    .ma2-bar-bg{height:6px;background:#e2e8f0;border-radius:999px;overflow:hidden;min-width:60px}
    .ma2-bar-fill{height:100%;background:#16a34a;border-radius:999px}
    .ma2-cities{display:flex;gap:8px;flex-wrap:wrap}
    .ma2-city-pill{background:#f1f5f9;border:1px solid #e2e8f0;border-radius:999px;padding:4px 10px;font-size:12px;color:#334155}
    .ma2-overlay{position:fixed;inset:0;background:rgba(15,23,42,.52);z-index:9999;display:flex;justify-content:center;align-items:flex-start;padding:24px 12px;overflow-y:auto}
    .ma2-modal{background:#fff;border-radius:16px;width:100%;max-width:760px;box-shadow:0 24px 60px rgba(15,23,42,.28);overflow:hidden;display:flex;flex-direction:column}
    .ma2-modal-hdr{display:flex;justify-content:space-between;align-items:center;padding:16px 20px;background:#0f172a;color:#fff;gap:12px}
    .ma2-modal-body{padding:18px 20px;display:flex;flex-direction:column;gap:14px;max-height:78vh;overflow-y:auto}
    .ma2-modal-ftr{display:flex;justify-content:flex-end;gap:10px;padding:12px 20px;border-top:1px solid #e2e8f0;background:#f8fafc;flex-wrap:wrap}
    .ma2-qr-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}
    .ma2-qr-btn{border:1px solid #cbd5e1;border-radius:10px;padding:10px 8px;min-height:40px;font-size:12.5px;font-weight:700;cursor:pointer;text-align:center;transition:.12s}
    .ma2-qr-blue{background:#eff6ff;color:#1e40af;border-color:#bfdbfe}
    .ma2-qr-green{background:#f0fdf4;color:#166534;border-color:#bbf7d0}
    .ma2-qr-indigo{background:#eef2ff;color:#3730a3;border-color:#c7d2fe}
    .ma2-qr-amber{background:#fffbeb;color:#92400e;border-color:#fde68a}
    .ma2-qr-orange{background:#fff7ed;color:#9a3412;border-color:#fed7aa}
    .ma2-qr-slate{background:#f1f5f9;color:#334155;border-color:#cbd5e1}
    .ma2-qr-purple{background:#faf5ff;color:#6b21a8;border-color:#e9d5ff}
    .ma2-qr-red{background:#fef2f2;color:#991b1b;border-color:#fecaca}
    .ma2-qr-btn:hover{filter:brightness(.95)}
    .ma2-form-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}
    .ma2-field label{display:block;font-size:12px;font-weight:600;color:#475569;margin-bottom:4px}
    .ma2-field .ma2-input,.ma2-field .ma2-select,.ma2-field .ma2-textarea{width:100%;box-sizing:border-box}
    .ma2-q-item{border:1px solid #e2e8f0;border-radius:10px;padding:10px 12px;background:#f8fafc}
    .ma2-q-en{font-size:13px;font-weight:700;color:#0f172a}
    .ma2-q-kn{font-size:12.5px;color:#1d4ed8;margin:3px 0 6px;font-weight:500}
    .ma2-rec-list{display:flex;flex-direction:column;gap:8px}
    .ma2-rec-item{border:1px solid #e2e8f0;border-radius:10px;padding:10px 12px;background:#f8fafc;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;font-size:12.5px}
    .ma2-rec-item audio{height:34px;flex:1;min-width:200px}
    .ma2-sec-title{font-size:14px;font-weight:800;color:#0f172a;margin:0 0 8px}
    .ma2-empty{grid-column:1 / -1;text-align:center;padding:40px 16px;color:#64748b;font-size:14px;background:#fff;border:1px dashed #cbd5e1;border-radius:16px}
    .hidden{display:none!important}
    @media (min-width:1280px){
      .ma2-list{grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}
    }
    @media (max-width:860px){
      .ma2-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}
      .ma2-grid-2,.ma2-insights,.ma2-form-grid,.ma2-wb-grid{grid-template-columns:1fr}
      .ma2-key-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
      .ma2-qr-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
    }
    @media (max-width:640px){
      .ma2-wrap{gap:16px}
      .ma2-kpis{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
      .ma2-kpi{padding:14px 14px;border-radius:14px}
      .ma2-kpi-v{font-size:24px}
      .ma2-tabs{gap:6px;padding:8px;border-radius:14px}
      .ma2-tab{padding:8px 12px;font-size:12.5px;min-height:38px}
      .ma2-filters{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:10px;padding:12px;border-radius:14px;width:100%;max-width:100%;box-sizing:border-box}
      .ma2-filters>.ma2-search-wrap{grid-column:1 / -1;min-width:0;width:100%}
      .ma2-filters>.ma2-branch-grp{grid-column:1 / -1;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));width:100%}
      .ma2-filters>.ma2-rec-toggle{grid-column:1 / -1;justify-content:center;width:100%;box-sizing:border-box}
      .ma2-filters>.ma2-select,.ma2-filters>.ma2-btn{width:100%;max-width:100%;min-width:0;box-sizing:border-box}
      .ma2-list{grid-template-columns:minmax(0,1fr);gap:14px}
      .ma2-card,.ma2-lead{padding:16px;border-radius:14px}
      .ma2-lead-name{font-size:17px}
      .ma2-key-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px 12px;padding:10px 12px}
      .ma2-wb-compact{grid-template-columns:repeat(2,minmax(0,1fr))}
      .ma2-card-actions{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;width:100%}
      .ma2-card-actions .ma2-btn{width:100%;justify-content:center;min-height:40px;font-size:13px;padding:8px 10px;box-sizing:border-box;overflow:hidden;text-overflow:ellipsis}
      .ma2-audio-row audio{max-width:100%;width:100%}
    }
  `;
  document.head.appendChild(style);
}

function renderImporterBox() {
  if (!_metaState.showImporter) return "";
  return `
    <div id="maImportBox" class="ma2-card" style="background:#f8fafc;border-color:#93c5fd">
      <div class="ma2-row ma2-between" style="margin-bottom:8px">
        <div class="ma2-sec-title" style="margin:0">📥 Import Excel / CSV Leads</div>
        <button type="button" class="ma2-btn ma2-btn-sm" id="maCloseImportBtn">✕ Close</button>
      </div>
      <div class="ma2-row" style="margin-bottom:8px">
        <input type="file" id="maImportFile" accept=".csv,.tsv,.txt" class="ma2-input" />
        <select id="maImportBranch" class="ma2-select">
          <option value="AUTO">Branch: Auto-detect</option>
          <option value="SMH">Force SMH (Mysuru)</option>
          <option value="SHH">Force SHH (Hassan)</option>
        </select>
        <button type="button" id="maRunImportBtn" class="ma2-btn ma2-btn-primary">Run Import</button>
        <span id="maImportStatus" style="font-size:11.5px;color:#334155"></span>
      </div>
      <textarea id="maImportPaste" class="ma2-textarea" rows="3" style="width:100%;box-sizing:border-box" placeholder="Paste Excel / TSV / CSV rows here (must include header row + 10-digit Phone Number)..."></textarea>
    </div>
  `;
}

function renderDrawerModal(lead, callList) {
  if (!lead) return "";
  const p10 = core10(lead.primary_phone || lead.normalized_phone);
  const callHist = getCallHistorySummary(callList);
  const recs = getPlayableRecordings(callList);
  const b = classifyLeadBucket(lead);
  const fupVal = lead.next_followup_at ? localDateKey(lead.next_followup_at) : "";
  const consultVal = lead.consultation_date ? localDateKey(lead.consultation_date) : "";
  const waMeta = getWaSendMeta(lead);
  const reschedCount = parseRescheduleCount(lead.notes);
  const waMsg = _metaState.waMessage || buildWhatsAppMessage(_metaState.waScenario, lead, _metaState.waDateTime);
  const waHref = p10 ? buildWaUrl(p10, waMsg) : "#";
  const showBusyCallback = b === "busy" || _metaState.tab === "busy";
  const busyCbLabel = lead.next_followup_at
    ? formatShortDate(lead.next_followup_at)
    : (lead.next_action || "Set Follow-up Date");

  return `
    <div class="ma2-overlay" id="ma2DrawerOverlay">
      <div class="ma2-modal" role="dialog" aria-modal="true" aria-label="Lead Details">
        <div class="ma2-modal-hdr">
          <div>
            <div style="font-size:15px;font-weight:800">${esc(lead.patient_name || "Unnamed Patient")}</div>
            <div style="font-size:11.5px;color:#cbd5e1;margin-top:2px">
              ${esc(p10 || "—")} · ${esc(String(lead.hospital_code || "").toUpperCase())} · 📞 ${callHist.total} Calls (${callHist.incoming} In • ${callHist.outgoing} Out) · ${esc(bucketLabel(b))}${waMeta.count > 0 ? ` · 💬 ${waMeta.count} WA sent` : ""}${reschedCount > 0 ? ` · Rescheduled: ${reschedCount}` : ""}
            </div>
          </div>
          <button type="button" class="ma2-btn ma2-btn-sm" id="ma2DrawerClose" style="background:#1e293b;color:#fff;border-color:#334155">✕ Close</button>
        </div>
        <div class="ma2-modal-body">
          ${(callHist.recentDates.length > 0 || showBusyCallback || waMeta.count > 0)
            ? `<div class="ma2-call-hist" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:7px 10px">
                ${callHist.recentDates.length > 0 ? `<span>📅 <strong>Calls on:</strong> ${esc(callHist.recentDatesText)}</span>` : `<span>No calls logged yet</span>`}
                ${callHist.lastCallIso ? `<span>🕒 <strong>Last call:</strong> ${esc(formatShortDateTime(callHist.lastCallIso))}</span>` : ""}
                ${showBusyCallback ? `<span>⏰ <strong>Callback:</strong> ${esc(busyCbLabel)}</span>` : ""}
                ${waMeta.count > 0 ? `<span class="ma2-wa-pill" title="Last sent: ${esc(waMeta.lastLabel || "")}">💬 ${waMeta.count} WA sent</span>` : ""}
              </div>`
            : ""
          }
          <div>
            <div class="ma2-sec-title" style="margin-bottom:4px">Call Attempt Timeline</div>
            ${renderContactTimelineHtml(callList, false)}
          </div>
          <div>
            <div class="ma2-sec-title" style="margin-bottom:4px">Complete Workbook Details</div>
            ${renderWorkbookDetailsHtml(lead, false)}
          </div>
          <div class="ma2-card" style="padding:10px;background:#f8fafc">
            <div class="ma2-row ma2-between" style="margin-bottom:8px">
              <div class="ma2-sec-title" style="margin:0">Quick Contact & Scenario WhatsApp</div>
              <div class="ma2-row">
                ${p10 ? `<a href="tel:+91${esc(p10)}" class="ma2-btn ma2-btn-primary ma2-btn-sm">📞 Call</a>` : ""}
                <button type="button" class="ma2-btn ma2-btn-sm ma2-open-questions" data-id="${esc(lead.id)}">❓ Questions</button>
              </div>
            </div>
            <div class="ma2-form-grid" style="margin-bottom:6px">
              <div class="ma2-field">
                <label>WhatsApp Scenario</label>
                <select id="ma2WaScenario" class="ma2-select">
                  ${WA_SCENARIOS.map((s) => `<option value="${s.id}" ${_metaState.waScenario === s.id ? "selected" : ""}>${esc(s.label)}</option>`).join("")}
                </select>
              </div>
              <div class="ma2-field">
                <label>Preferred Date / Time</label>
                <input type="text" id="ma2WaDateTime" class="ma2-input" value="${esc(_metaState.waDateTime)}" placeholder="e.g., Tomorrow 11:00 AM" />
              </div>
            </div>
            <textarea id="ma2WaText" class="ma2-textarea" rows="3" style="width:100%;box-sizing:border-box;margin-bottom:6px">${esc(waMsg)}</textarea>
            <div class="ma2-row ma2-between">
              <span style="font-size:11px;color:#64748b">${waMeta.count > 0 ? `Sent ${waMeta.count}x · Last: ${esc(waMeta.lastLabel || "—")}` : "Personalized with patient name & branch details"}</span>
              <a id="ma2WaSendBtn" href="${esc(waHref)}" target="_blank" rel="noopener" class="ma2-btn ma2-btn-wa ma2-btn-sm">💬 Send WhatsApp</a>
            </div>
          </div>

          <div>
            <div class="ma2-sec-title">1-Tap Patient Response (saves immediately — Follow-up & Taken Time require a Follow-up Date)</div>
            <div class="ma2-qr-grid">
              ${QUICK_RESPONSES.map((qr) => `
                <button type="button" class="ma2-qr-btn ${qr.cls} ma2-qr-action" data-id="${esc(lead.id)}" data-qr="${qr.id}">
                  ${qr.label}
                </button>
              `).join("")}
            </div>
          </div>

          <div class="ma2-form-grid">
            <div class="ma2-field">
              <label>Follow-up Date <span style="color:#dc2626">*</span> (reminder set 1 day before @ 10 AM)</label>
              <input type="date" id="maDrFollowup" class="ma2-input" value="${esc(fupVal)}" />
              <div class="ma2-ext-grp" style="margin-top:5px">
                <span style="font-size:10.5px;color:#64748b;font-weight:600">Need more time:</span>
                ${[1, 3, 7, 14].map((d) => `<button type="button" class="ma2-ext-btn" data-id="${esc(lead.id)}" data-days="${d}">+${d}d</button>`).join("")}
                ${reschedCount > 0 ? `<span class="ma2-resched-pill">Rescheduled: ${reschedCount}</span>` : ""}
              </div>
            </div>
            <div class="ma2-field">
              <label>Consultation Date</label>
              <input type="date" id="ma2EdConsult" class="ma2-input" value="${esc(consultVal)}" />
            </div>
            <div class="ma2-field">
              <label>Treatment</label>
              <input type="text" id="ma2EdTreat" class="ma2-input" value="${esc(lead.treatment || "")}" placeholder="IVF / IUI / Fertility" />
            </div>
            <div class="ma2-field">
              <label>City</label>
              <input type="text" id="ma2EdCity" class="ma2-input" value="${esc(lead.city || "")}" placeholder="Mysuru / Hassan" />
            </div>
            <div class="ma2-field" style="grid-column:1 / -1">
              <label>Remarks (patient_response)</label>
              <textarea id="ma2EdResp" class="ma2-textarea" rows="2" placeholder="Summary of conversation...">${esc(lead.patient_response || "")}</textarea>
            </div>
            <div class="ma2-field" style="grid-column:1 / -1">
              <label>Next Action</label>
              <input type="text" id="ma2EdNextAct" class="ma2-input" value="${esc(lead.next_action || "")}" placeholder="e.g., Callback tomorrow morning" />
            </div>
          </div>

          <div>
            <div class="ma2-sec-title">Call Recordings (${recs.length} playable)</div>
            ${recs.length === 0
              ? `<div style="font-size:12px;color:#64748b">No playable http/https recordings synced for this phone yet.</div>`
              : `<div class="ma2-rec-list">
                  ${recs.map((c) => `
                    <div class="ma2-rec-item">
                      <span>${esc(formatShortDateTime(c.started_at || c.created_at))} · ${esc(formatCallDuration(c.duration))}</span>
                      <audio controls preload="none" src="${esc(String(c.recording_url).trim())}"></audio>
                    </div>
                  `).join("")}
                </div>`
            }
          </div>
        </div>
        <div class="ma2-modal-ftr">
          <button type="button" class="ma2-btn" id="ma2OpenRemBtn" data-id="${esc(lead.id)}">🔔 Open in Reminders</button>
          <button type="button" class="ma2-btn ma2-btn-primary" id="ma2SaveLeadBtn" data-id="${esc(lead.id)}">💾 Save Lead</button>
        </div>
      </div>
    </div>
  `;
}

function renderQuestionsModal(lead) {
  if (!lead) return "";
  const parsed = parseIntakeFromNotes(lead.notes);
  if (!parsed.age && lead.age) parsed.age = String(lead.age);
  if (!parsed.married && lead.years_of_marriage) parsed.married = String(lead.years_of_marriage);

  return `
    <div class="ma2-overlay" id="ma2QOverlay">
      <div class="ma2-modal" role="dialog" aria-modal="true" aria-label="7 Santasa Fertility Questions">
        <div class="ma2-modal-hdr">
          <div>
            <div style="font-size:15px;font-weight:800">❓ 7 Santasa Fertility Questions</div>
            <div style="font-size:11.5px;color:#cbd5e1">${esc(lead.patient_name || "Patient")} · ${esc(core10(lead.primary_phone || lead.normalized_phone) || "—")}</div>
          </div>
          <button type="button" class="ma2-btn ma2-btn-sm" id="ma2QClose" style="background:#1e293b;color:#fff;border-color:#334155">✕ Close</button>
        </div>
        <div class="ma2-modal-body">
          <div class="ma2-insights">
            <div class="ma2-ins-box ma2-ins-do">
              <div class="ma2-ins-title">✅ Do Ask</div>
              <ul>
                <li>Use a warm, empathetic, unhurried tone.</li>
                <li>Ask medical history & previous scan/treatment comfort.</li>
                <li>Offer a convenient consultation slot with the doctor.</li>
              </ul>
            </div>
            <div class="ma2-ins-box ma2-ins-dont">
              <div class="ma2-ins-title">🚫 Do NOT Ask / Say</div>
              <ul>
                <li>Do NOT quote guaranteed success rates.</li>
                <li>Do NOT diagnose or prescribe medicines over the call.</li>
                <li>Do NOT pressure the patient — respect taken time.</li>
              </ul>
            </div>
          </div>

          <div style="display:flex;flex-direction:column;gap:8px">
            ${SANTASA_QUESTIONS.map((q) => `
              <div class="ma2-q-item">
                <div class="ma2-q-en">${esc(q.en)}</div>
                <div class="ma2-q-kn">${esc(q.kn)}</div>
                <input type="text" class="ma2-input ma2-q-input" data-qkey="${q.key}" value="${esc(parsed[q.key] || "")}" placeholder="${esc(q.placeholder)}" style="width:100%;box-sizing:border-box" />
              </div>
            `).join("")}
          </div>
        </div>
        <div class="ma2-modal-ftr">
          <button type="button" class="ma2-btn" id="ma2QCancel">Cancel</button>
          <button type="button" class="ma2-btn ma2-btn-green" id="ma2QSave" data-id="${esc(lead.id)}">💾 Save Answers</button>
        </div>
      </div>
    </div>
  `;
}

function renderAdminSummary({ metaLeads, allBranchMetaLeads, getCalls }) {
  const totalMeta = metaLeads.length;
  let converted = 0, followup = 0, notConverted = 0, called = 0;
  let notAns = 0, busy = 0, unreach = 0, notInt = 0;

  metaLeads.forEach((l) => {
    const b = classifyLeadBucket(l);
    if (b === "converted") converted++;
    else notConverted++;
    if (isFollowupSectionLead(l)) followup++;
    if (b === "not_answering") notAns++;
    if (b === "busy") busy++;
    if (b === "unreachable") unreach++;
    if (b === "not_interested") notInt++;
    if (getCalls(l).length > 0) called++;
  });

  const convPct = totalMeta ? ((converted / totalMeta) * 100).toFixed(1) : "0.0";
  const recoverable = followup + notAns + busy;
  const uncalled = Math.max(0, totalMeta - called);

  // Cities & converting cities
  const countBy = (arr, fn) => {
    const m = new Map();
    arr.forEach((x) => {
      const k = String(fn(x) || "").trim() || "Unknown";
      m.set(k, (m.get(k) || 0) + 1);
    });
    return Array.from(m.entries()).sort((a, b) => b[1] - a[1]).slice(0, 8);
  };
  const topCities = countBy(metaLeads, (l) => l.city);
  const topConvCities = countBy(metaLeads.filter((l) => classifyLeadBucket(l) === "converted"), (l) => l.city);

  // Monthly Matrix (highlight Jul-Dec 2026)
  const monthlyMap = new Map();
  const baseMonths = ["2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"];
  baseMonths.forEach((mk) => {
    monthlyMap.set(mk, { month: mk, total: 0, converted: 0, followup: 0, unreachableMix: 0, not_interested: 0 });
  });
  allBranchMetaLeads.forEach((l) => {
    const mk = getMonthKey(l.created_at);
    if (mk === "Unknown") return;
    if (!monthlyMap.has(mk)) {
      monthlyMap.set(mk, { month: mk, total: 0, converted: 0, followup: 0, unreachableMix: 0, not_interested: 0 });
    }
    const row = monthlyMap.get(mk);
    row.total++;
    const b = classifyLeadBucket(l);
    if (b === "converted") row.converted++;
    else if (isFollowupSectionLead(l)) row.followup++;
    else if (b === "not_answering" || b === "busy" || b === "unreachable") row.unreachableMix++;
    else if (b === "not_interested") row.not_interested++;
  });
  const monthlyRows = Array.from(monthlyMap.values()).sort((a, b) => a.month.localeCompare(b.month));

  // Telecaller leaderboard
  const execMap = new Map();
  const ensureExec = (name) => {
    if (!execMap.has(name)) {
      execMap.set(name, { exec: name, assigned: 0, contacted: 0, followup: 0, converted: 0 });
    }
    return execMap.get(name);
  };
  metaLeads.forEach((l) => {
    const exec = normalizeTelecallerName(l.telecalling_name || l.assigned_to_email);
    const row = ensureExec(exec);
    const b = classifyLeadBucket(l);
    row.assigned++;
    if (b !== "pending") row.contacted++;
    if (isFollowupSectionLead(l)) row.followup++;
    if (b === "converted") {
      const explicitOwner = extractConvBy(l);
      ensureExec(explicitOwner || exec).converted++;
    }
  });
  const leaderboard = Array.from(execMap.values()).sort((a, b) => b.converted - a.converted || b.assigned - a.assigned);
  const totalConvForShare = Math.max(1, leaderboard.reduce((acc, r) => acc + r.converted, 0));
  const topTelecaller = leaderboard.find((r) => r.assigned >= 5) || leaderboard[0];
  const topCityLabel = topConvCities[0]?.[0] || topCities[0]?.[0] || "—";

  return `
    <div class="ma2-kpis">
      <div class="ma2-kpi">
        <div class="ma2-kpi-l">Total Leads</div>
        <div class="ma2-kpi-v">${totalMeta}</div>
        <div class="ma2-kpi-s">${called} called · ${uncalled} uncalled</div>
      </div>
      <div class="ma2-kpi">
        <div class="ma2-kpi-l">Converted</div>
        <div class="ma2-kpi-v ma2-green">${converted}</div>
        <div class="ma2-kpi-s">${convPct}% conversion rate</div>
      </div>
      <div class="ma2-kpi">
        <div class="ma2-kpi-l">Follow-up Queue</div>
        <div class="ma2-kpi-v ma2-blue">${followup}</div>
        <div class="ma2-kpi-s">${recoverable} total recoverable</div>
      </div>
      <div class="ma2-kpi">
        <div class="ma2-kpi-l">Not Converted</div>
        <div class="ma2-kpi-v ma2-red">${notConverted}</div>
        <div class="ma2-kpi-s">${notAns} NA · ${busy} Busy · ${unreach} Unreach · ${notInt} NI</div>
      </div>
    </div>

    <div class="ma2-insights">
      <div class="ma2-ins-box ma2-ins-do">
        <div class="ma2-ins-title">✅ What To Do</div>
        <ul>
          <li>Prioritize <strong>${recoverable}</strong> recoverable leads (${followup} Follow-up, ${notAns} Not Answering, ${busy} Busy).</li>
          <li>Call <strong>${uncalled}</strong> uncalled leads first and capture the 7 Santasa questions.</li>
          <li>Scale ads in top market <strong>${esc(topCityLabel)}</strong>${topTelecaller ? `; coach using <strong>${esc(topTelecaller.exec)}</strong> (${topTelecaller.assigned ? ((topTelecaller.converted / topTelecaller.assigned) * 100).toFixed(1) : "0.0"}% conv).` : "."}</li>
        </ul>
      </div>
      <div class="ma2-ins-box ma2-ins-dont">
        <div class="ma2-ins-title">🚫 What NOT To Do</div>
        <ul>
          <li>Avoid calling <strong>${unreach}</strong> Unreachable / invalid numbers repeatedly.</li>
          <li>Do NOT chase <strong>${notInt}</strong> Not Interested leads — keep team focused on warm pipeline.</li>
          <li>Do NOT leave Follow-up / Taken Time leads without a scheduled reminder date.</li>
        </ul>
      </div>
    </div>

    <div class="ma2-card">
      <div class="ma2-row ma2-between" style="margin-bottom:8px">
        <div class="ma2-sec-title" style="margin:0">Reports & Leaderboards</div>
        <div class="ma2-row">
          <button type="button" class="ma2-btn ma2-btn-sm" id="maExportMonthlyCsvBtn">⬇ Monthly CSV</button>
          <button type="button" class="ma2-btn ma2-btn-sm" id="maExportScorecardCsvBtn">⬇ Scorecard CSV</button>
          <button type="button" class="ma2-btn ma2-btn-sm" id="maExportCsvBtn">⬇ 15-Col CSV</button>
          <button type="button" class="ma2-btn ma2-btn-primary ma2-btn-sm" id="maToggleImportBtn">📥 Import Excel / CSV</button>
        </div>
      </div>

      <div class="ma2-grid-2">
        <div class="ma2-tbl-wrap">
          <div style="font-size:11.5px;font-weight:700;color:#475569;margin-bottom:4px">Previous Months Report Matrix (Jul–Dec 2026)</div>
          <table class="ma2-tbl">
            <thead>
              <tr><th>Month</th><th>Total</th><th>Conv.</th><th>Conv %</th><th>Follow-up</th><th>NA/Busy/Unr</th><th>Not Int.</th></tr>
            </thead>
            <tbody>
              ${monthlyRows.map((r) => `
                <tr>
                  <td><strong>${esc(formatMonthLabel(r.month))}</strong></td>
                  <td>${r.total}</td>
                  <td class="ma2-green"><strong>${r.converted}</strong></td>
                  <td>${r.total ? ((r.converted / r.total) * 100).toFixed(1) : "0.0"}%</td>
                  <td class="ma2-blue">${r.followup}</td>
                  <td>${r.unreachableMix}</td>
                  <td class="ma2-red">${r.not_interested}</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>

        <div class="ma2-tbl-wrap">
          <div style="font-size:11.5px;font-weight:700;color:#475569;margin-bottom:4px">Telecaller Performance & Conversion Leaderboard</div>
          <table class="ma2-tbl">
            <thead>
              <tr><th>Telecaller</th><th>Asgn</th><th>Cont.</th><th>F-up</th><th>Conv.</th><th>Conv %</th><th>Share</th></tr>
            </thead>
            <tbody>
              ${leaderboard.map((r) => {
                const pct = r.assigned ? ((r.converted / r.assigned) * 100) : 0;
                const share = ((r.converted / totalConvForShare) * 100).toFixed(0);
                return `
                  <tr>
                    <td><strong>${esc(r.exec)}</strong></td>
                    <td>${r.assigned}</td>
                    <td>${r.contacted}</td>
                    <td class="ma2-blue">${r.followup}</td>
                    <td class="ma2-green"><strong>${r.converted}</strong></td>
                    <td>
                      <div style="display:flex;align-items:center;gap:5px">
                        <div class="ma2-bar-bg"><div class="ma2-bar-fill" style="width:${Math.min(100, pct * 3).toFixed(0)}%"></div></div>
                        <span>${pct.toFixed(1)}%</span>
                      </div>
                    </td>
                    <td>${share}%</td>
                  </tr>
                `;
              }).join("")}
            </tbody>
          </table>
        </div>
      </div>

      <div style="margin-top:10px">
        <div style="font-size:11.5px;font-weight:700;color:#475569;margin-bottom:4px">Top Cities & Converting Markets</div>
        <div class="ma2-cities">
          ${topConvCities.length
            ? topConvCities.map(([c, n]) => `<span class="ma2-city-pill" style="background:#dcfce7;border-color:#bbf7d0;color:#166534"><strong>${esc(c)}</strong>: ${n} conv</span>`).join("")
            : ""}
          ${topCities.map(([c, n]) => `<span class="ma2-city-pill">${esc(c)}: ${n}</span>`).join("")}
        </div>
      </div>
    </div>
  `;
}

export function renderMetaAdsPanel({ leads = [], calls = [], search = "", forcedBranch = null } = {}) {
  ensureStyles();
  const lockedBranch = forcedBranch && (forcedBranch === "SHH" || forcedBranch === "SMH") ? forcedBranch : null;
  if (lockedBranch) _metaState.branchFilter = lockedBranch;

  const callsMap = buildCallsMapByPhone(calls);
  const getCalls = (l) => callsMap.get(`${String(l.hospital_code || "").toUpperCase()}::${core10(l.primary_phone || l.normalized_phone)}`) || [];

  const activeBranch = lockedBranch || _metaState.branchFilter;
  const allBranchMetaLeads = (leads || [])
    .filter(isSantasaLead)
    .filter(isMetaLead)
    .filter((l) => activeBranch === "ALL" || String(l.hospital_code || "").toUpperCase() === activeBranch);

  const monthsAvailable = Array.from(new Set(allBranchMetaLeads.map((l) => getMonthKey(l.created_at)).filter((m) => m !== "Unknown"))).sort().reverse();
  const monthScoped = _metaState.monthFilter === "ALL"
    ? allBranchMetaLeads
    : allBranchMetaLeads.filter((l) => getMonthKey(l.created_at) === _metaState.monthFilter);

  const cityCountMap = new Map();
  monthScoped.forEach((l) => {
    const c = String(l.city || "").trim();
    if (!c) return;
    cityCountMap.set(c, (cityCountMap.get(c) || 0) + 1);
  });
  const cityEntries = Array.from(cityCountMap.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

  const cityScoped = _metaState.cityFilter === "ALL"
    ? monthScoped
    : monthScoped.filter((l) => String(l.city || "").trim() === _metaState.cityFilter);

  const telecallerCountMap = new Map();
  cityScoped.forEach((l) => {
    const tc = normalizeTelecallerName(l.telecalling_name || l.assigned_to_email);
    telecallerCountMap.set(tc, (telecallerCountMap.get(tc) || 0) + 1);
  });
  const telecallerEntries = Array.from(telecallerCountMap.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

  const telecallerScoped = _metaState.telecallerFilter === "ALL"
    ? cityScoped
    : cityScoped.filter((l) => normalizeTelecallerName(l.telecalling_name || l.assigned_to_email) === _metaState.telecallerFilter);

  const hasRecording = (l) => getPlayableRecordings(getCalls(l)).length > 0;
  const recordedCountInScope = telecallerScoped.filter(hasRecording).length;

  const recordedScoped = _metaState.recordedOnly
    ? telecallerScoped.filter(hasRecording)
    : telecallerScoped;

  const q = String(_metaState.search || search || "").trim().toLowerCase();
  const searched = q
    ? recordedScoped.filter((l) =>
        `${l.external_lead_id || ""} ${l.patient_name || ""} ${l.primary_phone || ""} ${l.city || ""} ${l.treatment || ""} ${l.lead_status || ""} ${l.assigned_to_email || ""} ${l.telecalling_name || ""} ${l.patient_response || ""} ${l.notes || ""}`
          .toLowerCase()
          .includes(q)
      )
    : recordedScoped;

  // Live counts for exact 7 sections (+ all for Admin)
  const counts = {
    today: 0,
    followup: 0,
    not_answering: 0,
    busy: 0,
    unreachable: 0,
    converted: 0,
    not_interested: 0,
    all: searched.length,
  };
  searched.forEach((l) => {
    if (isTodayLead(l)) counts.today++;
    const sec = getSectionKeyForLead(l);
    if (sec === "followup") counts.followup++;
    else if (sec === "not_answering") counts.not_answering++;
    else if (sec === "busy") counts.busy++;
    else if (sec === "unreachable") counts.unreachable++;
    else if (sec === "converted") counts.converted++;
    else if (sec === "not_interested") counts.not_interested++;
  });

  // Set default tab once per mode
  const initKey = lockedBranch ? `exec:${lockedBranch}` : "admin";
  if (_metaState.tabInitKey !== initKey || !_metaState.tab) {
    _metaState.tabInitKey = initKey;
    if (lockedBranch) {
      _metaState.tab = counts.today > 0 ? "today" : "followup";
    } else {
      _metaState.tab = "followup";
    }
    _metaState.sort = _metaState.tab === "followup" ? "followup_soon" : "newest";
    _metaState.visibleLimit = PAGE_SIZE;
  }
  if (lockedBranch && _metaState.tab === "all") _metaState.tab = counts.today > 0 ? "today" : "followup";

  // Filter by selected tab
  const filteredUnsorted = searched.filter((l) => {
    switch (_metaState.tab) {
      case "today": return isTodayLead(l);
      case "followup": return getSectionKeyForLead(l) === "followup";
      case "not_answering": return getSectionKeyForLead(l) === "not_answering";
      case "busy": return getSectionKeyForLead(l) === "busy";
      case "unreachable": return getSectionKeyForLead(l) === "unreachable";
      case "converted": return getSectionKeyForLead(l) === "converted";
      case "not_interested": return getSectionKeyForLead(l) === "not_interested";
      case "all":
      default: return true;
    }
  });

  // Sort results
  const tKey = todayKey();
  const toTs = (iso) => {
    if (!iso) return 0;
    const t = new Date(iso).getTime();
    return Number.isNaN(t) ? 0 : t;
  };
  const followupRank = (l) => {
    const fKey = localDateKey(l?.next_followup_at);
    if (!fKey) return 3; // undated last
    if (fKey > tKey) return 0; // tomorrow / upcoming first (ascending)
    if (fKey === tKey) return 1; // due today
    return 2; // overdue (clearly badged)
  };
  const activeSort = _metaState.sort || (_metaState.tab === "followup" ? "followup_soon" : "newest");
  const filtered = filteredUnsorted.slice().sort((a, b) => {
    if (activeSort === "followup_soon") {
      const ra = followupRank(a);
      const rb = followupRank(b);
      if (ra !== rb) return ra - rb;
      if (ra === 0) return toTs(a.next_followup_at) - toTs(b.next_followup_at);
      if (ra === 1) return toTs(a.next_followup_at) - toTs(b.next_followup_at);
      if (ra === 2) return toTs(b.next_followup_at) - toTs(a.next_followup_at);
      return toTs(b.created_at) - toTs(a.created_at);
    }
    if (activeSort === "oldest") {
      return (toTs(a.created_at) - toTs(b.created_at)) || (toTs(a.updated_at) - toTs(b.updated_at));
    }
    if (activeSort === "name_asc") {
      const na = String(a.patient_name || "").trim();
      const nb = String(b.patient_name || "").trim();
      if (!na && nb) return 1;
      if (na && !nb) return -1;
      return na.localeCompare(nb, "en-IN", { sensitivity: "base" });
    }
    if (activeSort === "most_calls") {
      const diff = getCalls(b).length - getCalls(a).length;
      if (diff !== 0) return diff;
      return toTs(b.created_at) - toTs(a.created_at);
    }
    // newest (default)
    return (toTs(b.created_at) - toTs(a.created_at)) || (toTs(b.updated_at) - toTs(a.updated_at));
  });

  // Load More (+50)
  const visibleLimit = Math.max(PAGE_SIZE, _metaState.visibleLimit || PAGE_SIZE);
  const endIdx = Math.min(filtered.length, visibleLimit);
  const remainingCount = Math.max(0, filtered.length - endIdx);
  const pageItems = filtered.slice(0, endIdx);

  const tabs = [
    { id: "today", label: "Today Leads", count: counts.today },
    { id: "followup", label: "Follow-up", count: counts.followup },
    { id: "not_answering", label: "Not Answering", count: counts.not_answering },
    { id: "busy", label: "Busy", count: counts.busy },
    { id: "unreachable", label: "Unreachable", count: counts.unreachable },
    { id: "converted", label: "Converted", count: counts.converted },
    { id: "not_interested", label: "Not Interested", count: counts.not_interested },
  ];
  if (!lockedBranch) tabs.push({ id: "all", label: "All", count: counts.all });

  const drawerLead = _metaState.drawerLeadId ? allBranchMetaLeads.find((l) => String(l.id) === String(_metaState.drawerLeadId)) || (leads || []).find((l) => String(l.id) === String(_metaState.drawerLeadId)) : null;
  const questionsLead = _metaState.questionsLeadId ? allBranchMetaLeads.find((l) => String(l.id) === String(_metaState.questionsLeadId)) || (leads || []).find((l) => String(l.id) === String(_metaState.questionsLeadId)) : null;

  return `
    <div class="ma2-wrap">
      ${lockedBranch
        ? `<div class="ma2-kpis">
            <div class="ma2-kpi"><div class="ma2-kpi-l">Today Leads</div><div class="ma2-kpi-v ma2-blue">${counts.today}</div></div>
            <div class="ma2-kpi"><div class="ma2-kpi-l">Follow-up</div><div class="ma2-kpi-v">${counts.followup}</div></div>
            <div class="ma2-kpi"><div class="ma2-kpi-l">Not Ans / Busy</div><div class="ma2-kpi-v ma2-amber">${counts.not_answering + counts.busy}</div></div>
            <div class="ma2-kpi"><div class="ma2-kpi-l">Converted</div><div class="ma2-kpi-v ma2-green">${counts.converted}</div></div>
          </div>`
        : renderAdminSummary({ metaLeads: monthScoped, allBranchMetaLeads, getCalls })
      }

      ${renderImporterBox()}

      <div class="ma2-tabs" role="tablist">
        ${tabs.map((t) => `
          <button type="button" class="ma2-tab ${_metaState.tab === t.id ? "active" : ""}" data-tab="${t.id}">
            <span>${esc(t.label)}</span>
            <span class="ma2-tab-cnt">${t.count}</span>
          </button>
        `).join("")}
      </div>

      ${!lockedBranch && _metaState.tab === "not_interested"
        ? `<div class="ma2-ni-banner">
            <div>
              <strong>🌱 Hopeful Re-engagement Mode:</strong> Every <strong>💬 WhatsApp</strong> click sends a personalized, zero-pressure message highlighting <strong>Dr. Sowmya Dinesh H R (25+ yrs)</strong> & <strong>Dr. Yogitha Rao Mudradi (22+ yrs)</strong> inviting them for just one hopeful consultation.
            </div>
            <div class="ma2-ni-links">
              <a href="${esc(SANTASA_BRAND.website)}" target="_blank" rel="noopener">🌐 Website</a>
              <a href="${esc(SANTASA_BRAND.instagram)}" target="_blank" rel="noopener">📸 Instagram</a>
              <a href="${esc(SANTASA_BRAND.youtube)}" target="_blank" rel="noopener">▶ YouTube</a>
            </div>
          </div>`
        : ""
      }

      <div class="ma2-filters">
        ${!lockedBranch
          ? `<div class="ma2-branch-grp">
              ${["ALL", "SMH", "SHH"].map((b) => `<button type="button" class="ma2-branch-btn ${activeBranch === b ? "active" : ""}" data-branch="${b}">${b}</button>`).join("")}
            </div>`
          : ""
        }
        <div class="ma2-search-wrap">
          <input type="text" id="maSearchInput" class="ma2-input" value="${esc(_metaState.search || search || "")}" placeholder="Search name, phone, city, treatment, remarks..." />
          <button type="button" id="maSearchClear" class="ma2-search-clr ${q ? "" : "hidden"}" title="Clear">✕</button>
        </div>
        <select id="maMonthFilter" class="ma2-select">
          <option value="ALL">All Months</option>
          ${monthsAvailable.map((m) => `<option value="${esc(m)}" ${_metaState.monthFilter === m ? "selected" : ""}>${esc(formatMonthLabel(m))}</option>`).join("")}
        </select>
        <select id="maCityFilter" class="ma2-select" aria-label="Filter by location">
          <option value="ALL">📍 All Locations (${monthScoped.length})</option>
          ${cityEntries.map(([c, cnt]) => `<option value="${esc(c)}" title="${esc(`${c} (${cnt})`)}" ${_metaState.cityFilter === c ? "selected" : ""}>${esc(truncateCityOptionLabel(c, cnt))}</option>`).join("")}
        </select>
        <select id="maTelecallerFilter" class="ma2-select" aria-label="Filter by telecaller">
          <option value="ALL">👤 All Telecallers (${cityScoped.length})</option>
          ${telecallerEntries.map(([tc, cnt]) => `<option value="${esc(tc)}" ${_metaState.telecallerFilter === tc ? "selected" : ""}>${esc(tc)} (${cnt})</option>`).join("")}
        </select>
        <select id="maSortSelect" class="ma2-select" aria-label="Sort leads">
          <option value="followup_soon" ${activeSort === "followup_soon" ? "selected" : ""}>Follow-up Soonest — Tomorrow First</option>
          <option value="newest" ${activeSort === "newest" ? "selected" : ""}>Newest First</option>
          <option value="oldest" ${activeSort === "oldest" ? "selected" : ""}>Oldest First</option>
          <option value="name_asc" ${activeSort === "name_asc" ? "selected" : ""}>Name A–Z</option>
          <option value="most_calls" ${activeSort === "most_calls" ? "selected" : ""}>Most Calls</option>
        </select>
        <label class="ma2-rec-toggle ${_metaState.recordedOnly ? "active" : ""}" title="Show only leads that have call recordings">
          <input type="checkbox" id="maRecordedOnly" ${_metaState.recordedOnly ? "checked" : ""} />
          <span>🎙 Recorded Only (${recordedCountInScope})</span>
        </label>
        ${lockedBranch
          ? `<button type="button" class="ma2-btn ma2-btn-sm" id="maToggleImportBtn">📥 Import</button>`
          : ""
        }
      </div>

      <div class="ma2-pager">
        <span><strong>${filtered.length ? `Showing ${endIdx} of ${filtered.length}` : "Showing 0 of 0"}</strong>${_metaState.recordedOnly ? " • Recorded Only" : ""}${_metaState.telecallerFilter !== "ALL" ? ` • ${esc(_metaState.telecallerFilter)}` : ""}</span>
      </div>

      <div class="ma2-list">
        ${pageItems.length === 0
          ? `<div class="ma2-empty">No leads in this section matching the current filters.</div>`
          : pageItems.map((l) => {
              const p10 = core10(l.primary_phone || l.normalized_phone);
              const lc = getCalls(l);
              const callHist = getCallHistorySummary(lc);
              const recs = getPlayableRecordings(lc);
              const b = classifyLeadBucket(l);
              const waSec = resolveWaSectionForLead(l, _metaState.tab);
              const waMeta = getWaSendMeta(l);
              const isFupCard = isFollowupSectionLead(l);
              const reschedCount = parseRescheduleCount(l.notes);
              const showBusyCb = b === "busy" || _metaState.tab === "busy";
              const busyCbText = l.next_followup_at ? formatShortDate(l.next_followup_at) : (l.next_action || "");
              const dueBadge = (isFupCard || _metaState.tab === "followup" || activeSort === "followup_soon") ? getFollowupDueBadge(l.next_followup_at) : null;
              const leadSec = _metaState.tab === "today" ? "today" : getSectionKeyForLead(l);
              const tcRaw = l.telecalling_name || l.assigned_to_email || "";
              const tcLabel = tcRaw ? normalizeTelecallerName(tcRaw) : "—";
              const fupLabel = l.next_followup_at ? formatShortDate(l.next_followup_at) : "—";
              const tl = getCallAttemptTimeline(lc);
              const firstContact = tl.attempts[0] || null;
              const latestContact = tl.latest || (tl.attempts.length > 1 ? tl.attempts[tl.attempts.length - 1] : null);
              const respText = String(l.patient_response || "").trim();
              const respClip = respText.length > 120 ? `${respText.slice(0, 120)}…` : respText;
              return `
                <div class="ma2-lead ma2-sec-${esc(leadSec)}" data-lead-id="${esc(l.id)}">
                  <div class="ma2-lead-top">
                    <div class="ma2-lead-head">
                      <div class="ma2-lead-title-row">
                        <button type="button" class="ma2-lead-name ma2-open-drawer" data-id="${esc(l.id)}">${esc(l.patient_name || "Unnamed Patient")}</button>
                        <span class="ma2-lead-phone">${esc(p10 || "—")}</span>
                      </div>
                      <div class="ma2-badges-row">
                        <span class="ma2-badge ${bucketBadgeClass(b)}">${esc(bucketLabel(b))}</span>
                        ${dueBadge ? `<span class="ma2-badge ${dueBadge.cls}">${esc(dueBadge.label)}</span>` : ""}
                        <span class="ma2-calls-badge">📞 ${callHist.total} Calls (${callHist.incoming} In • ${callHist.outgoing} Out)</span>
                        ${waMeta.count > 0 ? `<span class="ma2-wa-pill" title="Last sent: ${esc(waMeta.lastLabel || "")}">💬 ${waMeta.count} WA sent</span>` : ""}
                        ${reschedCount > 0 ? `<span class="ma2-resched-pill">Rescheduled: ${reschedCount}</span>` : ""}
                        ${!lockedBranch ? `<span class="ma2-badge ma2-b-gray">${esc(String(l.hospital_code || "").toUpperCase())}</span>` : ""}
                        ${showBusyCb && busyCbText ? `<span class="ma2-badge ma2-b-amber">⏰ Callback: ${esc(busyCbText)}</span>` : ""}
                      </div>
                    </div>
                  </div>

                  <div class="ma2-key-grid">
                    <div class="ma2-key-item">
                      <span class="ma2-key-k">City / Location</span>
                      <span class="ma2-key-v">${esc(l.city || "—")}</span>
                    </div>
                    <div class="ma2-key-item">
                      <span class="ma2-key-k">Treatment</span>
                      <span class="ma2-key-v">${esc(l.treatment || "—")}</span>
                    </div>
                    <div class="ma2-key-item">
                      <span class="ma2-key-k">Follow-up Date</span>
                      <span class="ma2-key-v">${esc(fupLabel)}</span>
                    </div>
                    <div class="ma2-key-item">
                      <span class="ma2-key-k">Telecaller</span>
                      <span class="ma2-key-v">${esc(tcLabel)}</span>
                    </div>
                  </div>

                  ${(respClip || tl.count > 0 || (showBusyCb && !busyCbText && callHist.lastCallIso))
                    ? `<div class="ma2-summary-line">
                        ${respClip ? `<div class="ma2-summary-row"><span class="ma2-summary-lbl">Response:</span><span${respText.length > 120 ? ` title="${esc(respText)}"` : ""}>${esc(respClip)}</span></div>` : ""}
                        ${tl.count > 0
                          ? `<div class="ma2-summary-row"><span class="ma2-summary-lbl">Contact:</span><span>${firstContact ? `<strong>1st:</strong> ${esc(firstContact.when)} (${esc(firstContact.dir)}, ${esc(firstContact.dur)})` : ""}${latestContact ? ` &nbsp;·&nbsp; <strong>Latest:</strong> ${esc(latestContact.when)} (${esc(latestContact.dir)}, ${esc(latestContact.dur)})` : ""}</span></div>`
                          : (showBusyCb && !busyCbText && callHist.lastCallIso ? `<div class="ma2-summary-row"><span class="ma2-summary-lbl">Last call:</span><span>${esc(formatShortDate(callHist.lastCallIso))}</span></div>` : "")
                        }
                      </div>`
                    : ""
                  }

                  ${recs.length > 0
                    ? `<div class="ma2-audio-row">
                        <span>🎙 ${recs.length} rec${recs.length > 1 ? "s" : ""}</span>
                        <audio controls preload="none" src="${esc(String(recs[0].recording_url).trim())}"></audio>
                        ${recs.length > 1 ? `<button type="button" class="ma2-btn ma2-btn-sm ma2-open-drawer" data-id="${esc(l.id)}">+${recs.length - 1} more</button>` : ""}
                      </div>`
                    : ""
                  }

                  <details class="ma2-details">
                    <summary>
                      <span>View Full Details &amp; Call History</span>
                      <span class="ma2-details-caret" aria-hidden="true">▾</span>
                    </summary>
                    <div class="ma2-details-body">
                      ${renderContactTimelineHtml(lc, false)}
                      ${renderWorkbookDetailsHtml(l, false)}
                    </div>
                  </details>

                  ${isFupCard
                    ? `<div class="ma2-ext-grp">
                        <span class="ma2-ext-lbl">Need more time:</span>
                        ${[1, 3, 7, 14].map((d) => `<button type="button" class="ma2-ext-btn" data-id="${esc(l.id)}" data-days="${d}">+${d}d</button>`).join("")}
                      </div>`
                    : ""
                  }

                  <div class="ma2-card-actions">
                    ${p10 ? `<a href="tel:+91${esc(p10)}" class="ma2-btn ma2-btn-primary">📞 Call</a>` : ""}
                    ${p10 ? `<button type="button" class="ma2-btn ma2-btn-wa ma2-wa-card-btn" data-id="${esc(l.id)}" data-section="${esc(waSec)}">💬 WhatsApp</button>` : ""}
                    <button type="button" class="ma2-btn ma2-open-questions" data-id="${esc(l.id)}">❓ Questions</button>
                    <button type="button" class="ma2-btn ma2-open-drawer" data-id="${esc(l.id)}">Open Lead →</button>
                  </div>
                </div>
              `;
            }).join("")
        }
      </div>

      ${remainingCount > 0
        ? `<div class="ma2-load-more-wrap">
            <span style="font-size:12px;color:#64748b">Showing ${endIdx} of ${filtered.length}</span>
            <button type="button" class="ma2-load-more-btn" id="maLoadMoreBtn">Load ${Math.min(PAGE_SIZE, remainingCount)} More</button>
          </div>`
        : filtered.length > 0
          ? `<div class="ma2-pager" style="justify-content:center;color:#64748b">Showing all ${filtered.length} of ${filtered.length}</div>`
          : ""
      }

      ${drawerLead ? renderDrawerModal(drawerLead, getCalls(drawerLead)) : ""}
      ${questionsLead ? renderQuestionsModal(questionsLead) : ""}
    </div>
  `;
}

export function bindMetaAdsEvents(bodyEl, { leads = [], calls = [], forcedBranch = null, onRefresh, onToast, onWhatsApp, onOpenReminders } = {}) {
  if (!bodyEl) return;
  const lockedBranch = forcedBranch && (forcedBranch === "SHH" || forcedBranch === "SMH") ? forcedBranch : null;
  const notify = (msg, type = "info") => { if (onToast) onToast(msg, type); };
  const callsMap = buildCallsMapByPhone(calls);
  const findLead = (id) => (leads || []).find((l) => String(l.id) === String(id)) || null;
  const getCallsForLead = (l) => l ? (callsMap.get(`${String(l.hospital_code || "").toUpperCase()}::${core10(l.primary_phone || l.normalized_phone)}`) || []) : [];

  // Branch filter (Admin)
  bodyEl.querySelectorAll(".ma2-branch-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      _metaState.branchFilter = btn.getAttribute("data-branch") || "ALL";
      _metaState.cityFilter = "ALL";
      _metaState.telecallerFilter = "ALL";
      _metaState.visibleLimit = PAGE_SIZE;
      if (onRefresh) onRefresh(false);
    });
  });

  // 7-Section tabs
  bodyEl.querySelectorAll(".ma2-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextTab = btn.getAttribute("data-tab") || "followup";
      _metaState.tab = nextTab;
      _metaState.sort = nextTab === "followup" ? "followup_soon" : "newest";
      _metaState.visibleLimit = PAGE_SIZE;
      if (onRefresh) onRefresh(false);
    });
  });

  // Month, City, Telecaller, Sort & Recorded-Only filters
  bodyEl.querySelector("#maMonthFilter")?.addEventListener("change", (e) => {
    _metaState.monthFilter = e.target.value || "ALL";
    _metaState.cityFilter = "ALL";
    _metaState.telecallerFilter = "ALL";
    _metaState.visibleLimit = PAGE_SIZE;
    if (onRefresh) onRefresh(false);
  });
  bodyEl.querySelector("#maCityFilter")?.addEventListener("change", (e) => {
    _metaState.cityFilter = e.target.value || "ALL";
    _metaState.telecallerFilter = "ALL";
    _metaState.visibleLimit = PAGE_SIZE;
    if (onRefresh) onRefresh(false);
  });
  bodyEl.querySelector("#maTelecallerFilter")?.addEventListener("change", (e) => {
    _metaState.telecallerFilter = e.target.value || "ALL";
    _metaState.visibleLimit = PAGE_SIZE;
    if (onRefresh) onRefresh(false);
  });
  bodyEl.querySelector("#maSortSelect")?.addEventListener("change", (e) => {
    _metaState.sort = e.target.value || "newest";
    _metaState.visibleLimit = PAGE_SIZE;
    if (onRefresh) onRefresh(false);
  });
  bodyEl.querySelector("#maRecordedOnly")?.addEventListener("change", (e) => {
    _metaState.recordedOnly = Boolean(e.target.checked);
    _metaState.visibleLimit = PAGE_SIZE;
    if (onRefresh) onRefresh(false);
  });

  // Search (debounced re-render)
  let searchTimer = null;
  const searchInp = bodyEl.querySelector("#maSearchInput");
  searchInp?.addEventListener("input", (e) => {
    _metaState.search = e.target.value;
    _metaState.visibleLimit = PAGE_SIZE;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      if (onRefresh) onRefresh(false);
    }, 180);
  });
  searchInp?.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      _metaState.search = "";
      _metaState.visibleLimit = PAGE_SIZE;
      if (onRefresh) onRefresh(false);
    }
  });
  bodyEl.querySelector("#maSearchClear")?.addEventListener("click", () => {
    _metaState.search = "";
    _metaState.visibleLimit = PAGE_SIZE;
    if (onRefresh) onRefresh(false);
  });

  // Load More (+50)
  bodyEl.querySelector("#maLoadMoreBtn")?.addEventListener("click", () => {
    _metaState.visibleLimit = (_metaState.visibleLimit || PAGE_SIZE) + PAGE_SIZE;
    if (onRefresh) onRefresh(false);
  });

  // Importer toggle & run
  bodyEl.querySelector("#maToggleImportBtn")?.addEventListener("click", () => {
    _metaState.showImporter = !_metaState.showImporter;
    if (onRefresh) onRefresh(false);
  });
  bodyEl.querySelector("#maCloseImportBtn")?.addEventListener("click", () => {
    _metaState.showImporter = false;
    if (onRefresh) onRefresh(false);
  });
  bodyEl.querySelector("#maImportFile")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    const ta = bodyEl.querySelector("#maImportPaste");
    if (ta) ta.value = text;
    const st = bodyEl.querySelector("#maImportStatus");
    const parsed = parseDelimitedText(text);
    if (st) st.textContent = `Loaded ${parsed.length} valid leads from ${file.name}`;
  });
  bodyEl.querySelector("#maRunImportBtn")?.addEventListener("click", async () => {
    const raw = bodyEl.querySelector("#maImportPaste")?.value || "";
    const branchMode = bodyEl.querySelector("#maImportBranch")?.value || "AUTO";
    const statusEl = bodyEl.querySelector("#maImportStatus");
    const rows = parseDelimitedText(raw);
    if (!rows.length) {
      notify("No valid rows found (need header row + 10-digit Phone Number).", "error");
      return;
    }
    let created = 0, merged = 0, failed = 0;
    for (let i = 0; i < rows.length; i++) {
      if (statusEl) statusEl.textContent = `Importing ${i + 1}/${rows.length}...`;
      const { data, error } = await supabase.rpc("ingest_meta_lead", {
        ...rows[i],
        p_hospital_code: lockedBranch || (branchMode === "AUTO" ? null : branchMode),
      });
      if (error || !data?.ok) failed++;
      else if (data.action === "created") created++;
      else merged++;
    }
    if (statusEl) statusEl.textContent = `Done: ${created} created, ${merged} merged, ${failed} failed`;
    notify(`Meta import complete: ${created} new, ${merged} merged, ${failed} failed`, failed ? "error" : "success");
    _metaState.showImporter = false;
    if (onRefresh) onRefresh(true);
  });

  // CSV Exports (Admin)
  const getExportRows = () => {
    const activeBranch = lockedBranch || _metaState.branchFilter;
    return (leads || []).filter(isSantasaLead).filter(isMetaLead)
      .filter((l) => activeBranch === "ALL" || String(l.hospital_code || "").toUpperCase() === activeBranch);
  };

  bodyEl.querySelector("#maExportCsvBtn")?.addEventListener("click", () => {
    const rows = getExportRows();
    const headers = [
      "Lead ID", "Date Received", "Patient Name", "Years of Marriage", "Phone Number",
      "City", "Age", "Treatment Interested", "Lead Status", "Consultation Date",
      "Follow-up Date", "Next Action", "Patient Responce", "Telecalling Name",
      "Coversion",
    ];
    const lines = [headers.join(",")];
    rows.forEach((l) => {
      lines.push([
        l.external_lead_id || "", l.created_at || "", l.patient_name || "", l.years_of_marriage || "",
        core10(l.primary_phone || l.normalized_phone), l.city || "", l.age || "", l.treatment || "",
        l.lead_status || "", l.consultation_date || "", l.next_followup_at || "", l.next_action || "",
        l.patient_response || "", l.assigned_to_email || l.telecalling_name || "",
        l.conversion_status || "",
      ].map(csvCell).join(","));
    });
    downloadCsv(`santasa-meta-leads-15col-${todayKey()}.csv`, lines);
    notify(`Exported ${rows.length} leads (15-Col CSV)`, "success");
  });

  bodyEl.querySelector("#maExportMonthlyCsvBtn")?.addEventListener("click", () => {
    const rows = getExportRows();
    const mMap = new Map();
    rows.forEach((l) => {
      const mk = getMonthKey(l.created_at);
      if (!mMap.has(mk)) mMap.set(mk, { month: mk, total: 0, converted: 0, followup: 0, naBusyUnr: 0, notInt: 0 });
      const r = mMap.get(mk);
      r.total++;
      const b = classifyLeadBucket(l);
      if (b === "converted") r.converted++;
      else if (isFollowupSectionLead(l)) r.followup++;
      else if (b === "not_answering" || b === "busy" || b === "unreachable") r.naBusyUnr++;
      else if (b === "not_interested") r.notInt++;
    });
    const lines = ["Month,Total,Converted,Conv %,Follow-up,Not Ans/Busy/Unreach,Not Interested"];
    Array.from(mMap.values()).sort((a, b) => a.month.localeCompare(b.month)).forEach((r) => {
      lines.push([
        formatMonthLabel(r.month), r.total, r.converted,
        r.total ? `${((r.converted / r.total) * 100).toFixed(1)}%` : "0.0%",
        r.followup, r.naBusyUnr, r.notInt,
      ].map(csvCell).join(","));
    });
    downloadCsv(`santasa-meta-monthly-${todayKey()}.csv`, lines);
    notify("Exported Monthly Report CSV", "success");
  });

  bodyEl.querySelector("#maExportScorecardCsvBtn")?.addEventListener("click", () => {
    const rows = getExportRows();
    const eMap = new Map();
    rows.forEach((l) => {
      const exec = normalizeTelecallerName(l.telecalling_name || l.assigned_to_email);
      if (!eMap.has(exec)) eMap.set(exec, { exec, assigned: 0, contacted: 0, followup: 0, converted: 0 });
      const r = eMap.get(exec);
      r.assigned++;
      const b = classifyLeadBucket(l);
      if (b !== "pending") r.contacted++;
      if (isFollowupSectionLead(l)) r.followup++;
      if (b === "converted") r.converted++;
    });
    const lines = ["Telecaller,Assigned,Contacted,Follow-up,Converted,Conv %"];
    Array.from(eMap.values()).sort((a, b) => b.converted - a.converted || b.assigned - a.assigned).forEach((r) => {
      lines.push([
        r.exec, r.assigned, r.contacted, r.followup, r.converted,
        r.assigned ? `${((r.converted / r.assigned) * 100).toFixed(1)}%` : "0.0%",
      ].map(csvCell).join(","));
    });
    downloadCsv(`santasa-meta-scorecard-${todayKey()}.csv`, lines);
    notify("Exported Telecaller Scorecard CSV", "success");
  });

  // Quick WhatsApp Button on every lead card
  bodyEl.querySelectorAll(".ma2-wa-card-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-id");
      const sec = btn.getAttribute("data-section") || "followup";
      const lead = findLead(id);
      if (!lead) return;
      const p10 = core10(lead.primary_phone || lead.normalized_phone);
      if (!p10) {
        notify("No valid 10-digit phone number for WhatsApp.", "error");
        return;
      }
      const msg = buildSectionWhatsAppMessage({
        section: sec,
        lead,
        followupDate: lead.next_followup_at ? formatShortDate(lead.next_followup_at) : "",
      });
      const url = buildWaUrl(p10, msg);
      window.open(url, "_blank", "noopener");
      const meta = await recordWaSend(supabase, lead, sec);
      notify(`WhatsApp opened for ${lead.patient_name || p10} (${meta?.count || 1} WA sent)`, "success");
      if (onRefresh) onRefresh(false);
    });
  });

  // Unlimited "Need More Time" Quick-Extend (+1d / +3d / +7d / +14d) on cards & drawer
  bodyEl.querySelectorAll(".ma2-ext-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-id");
      const days = parseInt(btn.getAttribute("data-days") || "0", 10);
      const lead = findLead(id);
      if (!lead || !days) return;
      const newIso = extendFollowupDateIso(lead.next_followup_at, days);
      const { notes: newNotes, count } = incrementRescheduledInNotes(lead.notes);
      const nowIso = new Date().toISOString();
      const { error } = await supabase
        .from("leads")
        .update({ next_followup_at: newIso, notes: newNotes, updated_at: nowIso })
        .eq("id", id);
      if (error) {
        notify(`Reschedule failed: ${error.message}`, "error");
        return;
      }
      lead.next_followup_at = newIso;
      lead.notes = newNotes;
      await upsertFollowupReminder(lead, lead.lead_status || "Follow-up", newIso);
      const fupEl = bodyEl.querySelector("#maDrFollowup");
      if (fupEl && String(_metaState.drawerLeadId) === String(id)) {
        fupEl.value = localDateKey(newIso);
        fupEl.classList.remove("ma2-input-req");
      }
      notify(`Rescheduled +${days}d → ${formatShortDate(newIso)} [Rescheduled: ${count}]`, "success");
      if (onRefresh) onRefresh(true);
    });
  });

  // Open Lead Drawer
  bodyEl.querySelectorAll(".ma2-open-drawer").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.getAttribute("data-id");
      const lead = findLead(id);
      const defaultScen = lead ? resolveWaSectionForLead(lead, _metaState.tab) : "appt_booked";
      const validScen = WA_SCENARIOS.some((s) => s.id === defaultScen) ? defaultScen : "followup";
      _metaState.drawerLeadId = id;
      _metaState.waScenario = validScen;
      _metaState.waDateTime = lead?.next_followup_at ? formatShortDate(lead.next_followup_at) : "";
      _metaState.waMessage = lead ? buildWhatsAppMessage(validScen, lead, _metaState.waDateTime) : "";
      if (onRefresh) onRefresh(false);
    });
  });

  // Close Drawer
  const closeDrawer = () => { _metaState.drawerLeadId = null; if (onRefresh) onRefresh(false); };
  bodyEl.querySelector("#ma2DrawerClose")?.addEventListener("click", closeDrawer);
  bodyEl.querySelector("#ma2DrawerOverlay")?.addEventListener("click", (e) => {
    if (e.target.id === "ma2DrawerOverlay") closeDrawer();
  });

  // Clear required highlight on Follow-up Date change
  bodyEl.querySelector("#maDrFollowup")?.addEventListener("input", (e) => {
    if (e.target.value) e.target.classList.remove("ma2-input-req");
  });
  bodyEl.querySelector("#maDrFollowup")?.addEventListener("change", (e) => {
    if (e.target.value) e.target.classList.remove("ma2-input-req");
  });

  // Scenario WhatsApp controls inside Drawer
  const syncWaLink = () => {
    const lead = findLead(_metaState.drawerLeadId);
    const p10 = core10(lead?.primary_phone || lead?.normalized_phone);
    const txt = bodyEl.querySelector("#ma2WaText")?.value || "";
    _metaState.waMessage = txt;
    const sendBtn = bodyEl.querySelector("#ma2WaSendBtn");
    if (sendBtn && p10) sendBtn.href = buildWaUrl(p10, txt);
  };
  bodyEl.querySelector("#ma2WaScenario")?.addEventListener("change", (e) => {
    const lead = findLead(_metaState.drawerLeadId);
    _metaState.waScenario = e.target.value;
    const dt = bodyEl.querySelector("#ma2WaDateTime")?.value || "";
    const msg = buildWhatsAppMessage(_metaState.waScenario, lead, dt);
    _metaState.waMessage = msg;
    const ta = bodyEl.querySelector("#ma2WaText");
    if (ta) ta.value = msg;
    syncWaLink();
  });
  bodyEl.querySelector("#ma2WaDateTime")?.addEventListener("input", (e) => {
    const lead = findLead(_metaState.drawerLeadId);
    _metaState.waDateTime = e.target.value;
    const msg = buildWhatsAppMessage(_metaState.waScenario, lead, _metaState.waDateTime);
    _metaState.waMessage = msg;
    const ta = bodyEl.querySelector("#ma2WaText");
    if (ta) ta.value = msg;
    syncWaLink();
  });
  bodyEl.querySelector("#ma2WaText")?.addEventListener("input", syncWaLink);
  bodyEl.querySelector("#ma2WaSendBtn")?.addEventListener("click", async () => {
    const lead = findLead(_metaState.drawerLeadId);
    if (!lead) return;
    const meta = await recordWaSend(supabase, lead, _metaState.waScenario || "followup");
    notify(`WhatsApp tracked (${meta?.count || 1} WA sent)`, "success");
    setTimeout(() => { if (onRefresh) onRefresh(false); }, 150);
  });

  // 1-Tap Patient Response Buttons
  bodyEl.querySelectorAll(".ma2-qr-action").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-id");
      const qrId = btn.getAttribute("data-qr");
      const qr = QUICK_RESPONSES.find((x) => x.id === qrId);
      const lead = findLead(id);
      if (!qr || !lead) return;

      const fupEl = bodyEl.querySelector("#maDrFollowup");
      const fupInput = fupEl?.value?.trim() || "";
      if ((qr.id === "followup" || qr.id === "taken_time") && !fupInput) {
        notify("Pick a Follow-up Date first!", "error");
        if (fupEl) {
          fupEl.classList.add("ma2-input-req");
          fupEl.focus();
          fupEl.scrollIntoView({ behavior: "smooth", block: "center" });
        }
        return;
      }

      const nowIso = new Date().toISOString();
      const payload = { lead_status: qr.status, updated_at: nowIso };
      if (qr.id === "converted") payload.conversion_status = "Converted";
      let targetDateIso = null;
      if (qr.remind) {
        const consultInput = bodyEl.querySelector("#ma2EdConsult")?.value;
        targetDateIso = (qr.id === "appt_booked" && consultInput)
          ? new Date(`${consultInput}T10:00:00`).toISOString()
          : fupInput
            ? new Date(`${fupInput}T10:00:00`).toISOString()
            : (() => {
                const t = new Date();
                t.setDate(t.getDate() + 1);
                t.setHours(10, 0, 0, 0);
                return t.toISOString();
              })();
        if (!lead.next_followup_at || fupInput) payload.next_followup_at = targetDateIso;
      }

      const { error } = await supabase.from("leads").update(payload).eq("id", id);
      if (error) {
        notify(`Update failed: ${error.message}`, "error");
        return;
      }
      // Update in-memory lead so tab switch & counts reflect immediately
      Object.assign(lead, payload);
      if (qr.remind) {
        await upsertFollowupReminder(lead, qr.status, targetDateIso);
      }
      const remIso = qr.remind ? computePreDateReminderIso(targetDateIso) : null;
      notify(
        `Marked as ${qr.status}${qr.remind ? ` + Reminder set for ${formatShortDate(remIso)} 10:00 AM` : ""}`,
        "success"
      );
      _metaState.drawerLeadId = null;
      _metaState.tab = qr.targetTab;
      _metaState.sort = qr.targetTab === "followup" ? "followup_soon" : "newest";
      _metaState.visibleLimit = PAGE_SIZE;
      if (onRefresh) onRefresh(true);
    });
  });

  // Save Lead inside Drawer
  bodyEl.querySelector("#ma2SaveLeadBtn")?.addEventListener("click", async (e) => {
    const id = e.currentTarget.getAttribute("data-id");
    const lead = findLead(id);
    const fupVal = bodyEl.querySelector("#maDrFollowup")?.value;
    const consultVal = bodyEl.querySelector("#ma2EdConsult")?.value;
    const payload = {
      next_followup_at: fupVal ? new Date(`${fupVal}T10:00:00`).toISOString() : null,
      consultation_date: consultVal ? new Date(`${consultVal}T10:00:00`).toISOString() : null,
      treatment: bodyEl.querySelector("#ma2EdTreat")?.value?.trim() || null,
      city: bodyEl.querySelector("#ma2EdCity")?.value?.trim() || null,
      patient_response: bodyEl.querySelector("#ma2EdResp")?.value?.trim() || null,
      next_action: bodyEl.querySelector("#ma2EdNextAct")?.value?.trim() || null,
      updated_at: new Date().toISOString(),
    };
    const { error } = await supabase.from("leads").update(payload).eq("id", id);
    if (error) {
      notify(`Save failed: ${error.message}`, "error");
      return;
    }
    if (payload.next_followup_at && lead) {
      await upsertFollowupReminder(lead, lead.lead_status || "Follow-up", payload.next_followup_at, payload.next_action || null);
    }
    notify("Lead saved!", "success");
    _metaState.drawerLeadId = null;
    if (onRefresh) onRefresh(true);
  });

  // Open in Reminders
  bodyEl.querySelector("#ma2OpenRemBtn")?.addEventListener("click", (e) => {
    const id = e.currentTarget.getAttribute("data-id");
    const lead = findLead(id);
    if (onOpenReminders) {
      onOpenReminders(lead || { id });
    } else {
      notify("Reminders view opened.", "info");
    }
  });

  // Open Questions Modal
  bodyEl.querySelectorAll(".ma2-open-questions").forEach((el) => {
    el.addEventListener("click", () => {
      _metaState.questionsLeadId = el.getAttribute("data-id");
      if (onRefresh) onRefresh(false);
    });
  });

  // Close Questions Modal
  const closeQ = () => { _metaState.questionsLeadId = null; if (onRefresh) onRefresh(false); };
  bodyEl.querySelector("#ma2QClose")?.addEventListener("click", closeQ);
  bodyEl.querySelector("#ma2QCancel")?.addEventListener("click", closeQ);
  bodyEl.querySelector("#ma2QOverlay")?.addEventListener("click", (e) => {
    if (e.target.id === "ma2QOverlay") closeQ();
  });

  // Save Questions Answers into lead.notes [Intake] line
  bodyEl.querySelector("#ma2QSave")?.addEventListener("click", async (e) => {
    const id = e.currentTarget.getAttribute("data-id");
    const lead = findLead(id);
    if (!lead) return;
    const answers = {};
    bodyEl.querySelectorAll(".ma2-q-input").forEach((inp) => {
      answers[inp.getAttribute("data-qkey")] = inp.value;
    });
    const newNotes = mergeIntakeIntoNotes(lead.notes, answers);
    const { error } = await supabase
      .from("leads")
      .update({ notes: newNotes, updated_at: new Date().toISOString() })
      .eq("id", id);
    if (error) {
      notify(`Failed to save answers: ${error.message}`, "error");
      return;
    }
    lead.notes = newNotes;
    notify("7 Questions answers saved to lead notes!", "success");
    _metaState.questionsLeadId = null;
    if (onRefresh) onRefresh(true);
  });

  // Suppress unused helper lint warning if onWhatsApp is passed by host
  void onWhatsApp;
  void getCallsForLead;
}
