// ============================================================================
// Santasa CRM — Meta Ads Lead Manager, Importer & Performance Scorecard
// Strictly scoped to Santasa branches (SMH & SHH). Never touches SSM or EDC.
// ============================================================================
import { supabase } from "./supabase.js";

const _metaState = {
  branchFilter: "ALL", // ALL | SMH | SHH
  chipFilter: "all", // all | interested | taken_time | not_answering | busy | unreachable | converted | not_interested | pending | uncalled
  monthFilter: "ALL", // ALL | YYYY-MM
  search: "",
  showImporter: false,
  editingLeadId: null,
  showReports: true,
};

const RECOVERABLE_BUCKETS = new Set(["interested", "taken_time", "busy", "not_answering"]);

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
  if (st.includes("intrest") || st.includes("interest")) return "interested";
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

function bucketLabel(b) {
  switch (b) {
    case "interested": return "Interested";
    case "taken_time": return "Taken Time";
    case "not_answering": return "Not Answering";
    case "busy": return "Busy";
    case "unreachable": return "Unreachable";
    case "converted": return "Converted";
    case "not_interested": return "Not Interested";
    default: return "Pending";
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
  // DD-MM-YYYY or DD/MM/YYYY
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

function isConvertedLead(l) {
  const conv = String(l?.conversion_status || "").toLowerCase();
  const st = String(l?.lead_status || "").toLowerCase();
  return (conv && !["no", "none", "pending", "0", "false"].includes(conv)) || st.includes("converted") || st.includes("surgery done");
}

function isBookedLead(l) {
  const st = String(l?.lead_status || "").toLowerCase();
  return Boolean(l?.consultation_date) || st.includes("booked") || st.includes("consultation done");
}

function buildCallsMapByPhone(calls = []) {
  const map = new Map();
  calls.forEach((c) => {
    const p10 = core10(c.normalized_phone || c.phone_number);
    if (!p10) return;
    const h = String(c.hospital_code || (String(c.hospital_id || "").includes("shh") ? "SHH" : String(c.hospital_id || "").includes("smh") ? "SMH" : "")).toUpperCase();
    if (!h) return;
    const key = `${h}::${p10}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(c);
  });
  return map;
}

function isPlayableRecordingUrl(url) {
  return Boolean(url && String(url).trim().startsWith("http"));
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

export function renderMetaAdsPanel({ leads = [], calls = [], search = "", forcedBranch = null } = {}) {
  const lockedBranch = forcedBranch && (forcedBranch === "SHH" || forcedBranch === "SMH") ? forcedBranch : null;
  if (lockedBranch) _metaState.branchFilter = lockedBranch;
  const callsMap = buildCallsMapByPhone(calls);
  const allBranchMetaLeads = (leads || [])
    .filter(isSantasaLead)
    .filter(isMetaLead)
    .filter((l) => (lockedBranch || _metaState.branchFilter) === "ALL" || String(l.hospital_code || "").toUpperCase() === (lockedBranch || _metaState.branchFilter));

  const monthsAvailable = Array.from(new Set(allBranchMetaLeads.map((l) => getMonthKey(l.created_at)).filter((m) => m !== "Unknown"))).sort();
  const metaLeads = _metaState.monthFilter === "ALL"
    ? allBranchMetaLeads
    : allBranchMetaLeads.filter((l) => getMonthKey(l.created_at) === _metaState.monthFilter);

  const q = String(_metaState.search || search || "").trim().toLowerCase();
  const searched = q
    ? metaLeads.filter((l) =>
        `${l.external_lead_id || ""} ${l.patient_name || ""} ${l.primary_phone || ""} ${l.city || ""} ${l.treatment || ""} ${l.lead_status || ""} ${l.assigned_to_email || ""} ${l.telecalling_name || ""} ${l.patient_response || ""} ${l.notes || ""}`
          .toLowerCase()
          .includes(q)
      )
    : metaLeads;

  const getCalls = (l) => callsMap.get(`${String(l.hospital_code || "").toUpperCase()}::${core10(l.primary_phone || l.normalized_phone)}`) || [];

  // Bucket counts
  const bucketCounts = {
    interested: 0, taken_time: 0, not_answering: 0, busy: 0,
    unreachable: 0, converted: 0, not_interested: 0, pending: 0,
  };
  let calledCount = 0, connectedCount = 0, recordedCount = 0, bookedCount = 0;
  metaLeads.forEach((l) => {
    const b = classifyLeadBucket(l);
    bucketCounts[b] = (bucketCounts[b] || 0) + 1;
    const lc = getCalls(l);
    if (lc.length > 0) calledCount++;
    if (lc.some((c) => Number(c.duration || 0) > 0)) connectedCount++;
    if (lc.some((c) => Boolean(c.recording_url))) recordedCount++;
    if (isBookedLead(l)) bookedCount++;
  });
  const totalMeta = metaLeads.length;
  const convertedCount = bucketCounts.converted;
  const recoverableCount = bucketCounts.interested + bucketCounts.taken_time + bucketCounts.not_answering + bucketCounts.busy;
  const uncalledCount = Math.max(0, totalMeta - calledCount);

  // Apply chip filter for list
  const displayed = searched.filter((l) => {
    if (_metaState.chipFilter === "all") return true;
    if (_metaState.chipFilter === "uncalled") return getCalls(l).length === 0 && classifyLeadBucket(l) !== "converted";
    return classifyLeadBucket(l) === _metaState.chipFilter;
  });

  // Monthly Report Matrix (across all months for selected branch)
  const monthlyMap = new Map();
  allBranchMetaLeads.forEach((l) => {
    const mk = getMonthKey(l.created_at);
    if (!monthlyMap.has(mk)) {
      monthlyMap.set(mk, { month: mk, total: 0, converted: 0, interested: 0, taken_time: 0, not_answering: 0, busy: 0, unreachable: 0, not_interested: 0, pending: 0 });
    }
    const row = monthlyMap.get(mk);
    row.total++;
    const b = classifyLeadBucket(l);
    row[b] = (row[b] || 0) + 1;
  });
  const monthlyRows = Array.from(monthlyMap.values()).sort((a, b) => a.month.localeCompare(b.month));

  // Center split
  const centerMap = { SMH: { total: 0, conv: 0, recov: 0 }, SHH: { total: 0, conv: 0, recov: 0 } };
  allBranchMetaLeads.forEach((l) => {
    const hc = String(l.hospital_code || "SMH").toUpperCase();
    if (!centerMap[hc]) return;
    centerMap[hc].total++;
    const b = classifyLeadBucket(l);
    if (b === "converted") centerMap[hc].conv++;
    if (RECOVERABLE_BUCKETS.has(b)) centerMap[hc].recov++;
  });

  // Breakdowns
  const countBy = (arr, fn) => {
    const m = new Map();
    arr.forEach((x) => {
      const k = fn(x) || "Unknown";
      m.set(k, (m.get(k) || 0) + 1);
    });
    return Array.from(m.entries()).sort((a, b) => b[1] - a[1]).slice(0, 8);
  };
  const topCities = countBy(metaLeads, (l) => l.city);
  const topConvertingCities = countBy(metaLeads.filter((l) => classifyLeadBucket(l) === "converted"), (l) => l.city);
  const topTreatments = countBy(metaLeads, (l) => l.treatment);

  // Individual Telecaller Performance & Conversion Leaderboard
  const execMap = new Map();
  const ensureExec = (name) => {
    if (!execMap.has(name)) {
      execMap.set(name, { exec: name, assigned: 0, contacted: 0, pending: 0, interested: 0, followup: 0, converted: 0, not_interested: 0, unreachable: 0, called: 0, recorded: 0 });
    }
    return execMap.get(name);
  };
  metaLeads.forEach((l) => {
    const exec = normalizeTelecallerName(l.telecalling_name || l.assigned_to_email);
    const row = ensureExec(exec);
    const lc = getCalls(l);
    const b = classifyLeadBucket(l);
    row.assigned++;
    if (b === "pending") row.pending++; else row.contacted++;
    if (b === "interested") row.interested++;
    if (RECOVERABLE_BUCKETS.has(b)) row.followup++;
    if (b === "not_interested") row.not_interested++;
    if (b === "unreachable") row.unreachable++;
    if (lc.length > 0) row.called++;
    if (lc.some((c) => Boolean(c.recording_url))) row.recorded++;
    if (b === "converted") {
      const explicitOwner = extractConvBy(l);
      if (explicitOwner) {
        ensureExec(explicitOwner).converted++;
      } else {
        row.converted++;
      }
    }
  });
  const leaderboardRows = Array.from(execMap.values()).sort((a, b) => b.converted - a.converted || b.assigned - a.assigned);
  const totalConvForShare = Math.max(1, leaderboardRows.reduce((acc, r) => acc + r.converted, 0));

  const editLead = _metaState.editingLeadId ? metaLeads.find((l) => l.id === _metaState.editingLeadId) : null;

  const cardsHtml = displayed.length
    ? displayed.slice(0, 100).map((l) => {
        const lc = getCalls(l);
        const inCount = lc.filter((c) => String(c?.direction || "").toLowerCase().includes("in")).length;
        const outCount = lc.filter((c) => String(c?.direction || "").toLowerCase().includes("out")).length;
        const playableRecs = getPlayableRecordings(lc);
        const p10 = core10(l.primary_phone || l.normalized_phone);
        const hCode = String(l.hospital_code || "SMH").toUpperCase();
        const ageMins = l.created_at ? Math.max(0, Math.round((Date.now() - new Date(l.created_at).getTime()) / 60000)) : 0;
        const callCountLabel = lc.length === 1
          ? `1 Call (${inCount} In • ${outCount} Out)`
          : `${lc.length} Calls (${inCount} In • ${outCount} Out)`;
        const slaTag = lc.length === 0 && !isConvertedLead(l)
          ? ageMins > 15
            ? `<span class="pt-status-badge pt-status-noreply">🔥 Uncalled</span>`
            : `<span class="badge-pill in-progress">⏱ New (${ageMins}m)</span>`
          : `<span class="badge-pill completed">📞 ${callCountLabel}</span>`;
        const bKey = classifyLeadBucket(l);
        const bText = bucketLabel(bKey);
        const remTabTarget = bKey === "converted" ? "completed" : isBookedLead(l) ? "appointment" : "followup";
        const convTag = bKey === "converted"
          ? `<span class="badge-pill converted">✅ ${esc(l.conversion_status || "Converted")}</span>`
          : "";
        const intakeSnippet = l.notes && String(l.notes).includes("[Intake]")
          ? String(l.notes).split("\n").find((line) => line.startsWith("[Intake]")) || ""
          : "";
        const searchBlob = `${l.external_lead_id || ""} ${l.patient_name || ""} ${l.primary_phone || ""} ${l.city || ""} ${l.treatment || ""} ${l.lead_status || ""} ${bText} ${l.assigned_to_email || ""} ${l.telecalling_name || ""} ${l.patient_response || ""} ${l.notes || ""}`.toLowerCase();

        return `
        <article class="content-card ma-lead-card ma-branch-${hCode === "SMH" ? "smh" : "shh"}" data-search-text="${esc(searchBlob)}">
          <div class="ma-lead-top">
            <div class="ma-lead-identity">
              <div class="ma-lead-title-row">
                <span class="tenant-pill ${hCode === "SMH" ? "smh" : "shh"}">${hCode}</span>
                <strong class="ma-lead-name">${esc(l.patient_name || "Meta Lead")}</strong>
                ${l.external_lead_id ? `<span class="ma-lead-id">#${esc(l.external_lead_id)}</span>` : ""}
              </div>
              <div class="ma-lead-sub">
                <span class="ma-phone-mono">${esc(p10)}</span>
                ${l.city ? `<span class="ma-dot">•</span><span>${esc(l.city)}</span>` : ""}
                ${l.age ? `<span class="ma-dot">•</span><span>Age ${esc(l.age)}</span>` : ""}
                ${l.years_of_marriage ? `<span class="ma-dot">•</span><span>Married ${esc(l.years_of_marriage)}</span>` : ""}
              </div>
            </div>
            <div class="ma-lead-badges">
              ${slaTag}
              <span class="badge-pill in-progress">${esc(l.lead_status || "New")}</span>
              ${convTag}
            </div>
          </div>

          <div class="ma-info-grid">
            <div class="ma-info-cell">
              <span class="ma-info-label">Treatment</span>
              <span class="ma-info-val">${esc(l.treatment || "—")}</span>
            </div>
            <div class="ma-info-cell">
              <span class="ma-info-label">Received</span>
              <span class="ma-info-val">${esc(formatShortDate(l.created_at))}</span>
            </div>
            <div class="ma-info-cell">
              <span class="ma-info-label">Follow-up</span>
              <span class="ma-info-val">${esc(formatShortDate(l.next_followup_at))}</span>
            </div>
            <div class="ma-info-cell">
              <span class="ma-info-label">Consultation</span>
              <span class="ma-info-val">${esc(formatShortDate(l.consultation_date))}</span>
            </div>
            <div class="ma-info-cell">
              <span class="ma-info-label">Telecaller</span>
              <span class="ma-info-val">${esc(l.assigned_to_email || l.telecalling_name || "Unassigned")}</span>
            </div>
          </div>

          ${(l.next_action || l.patient_response || intakeSnippet) ? `
          <div class="ma-note-box">
            ${l.next_action ? `<div><span class="ma-note-k">Next Action:</span> ${esc(l.next_action)}</div>` : ""}
            ${l.patient_response ? `<div><span class="ma-note-k">Response:</span> ${esc(l.patient_response)}</div>` : ""}
            ${intakeSnippet ? `<div><span class="ma-note-k">Clinical Intake:</span> ${esc(intakeSnippet.replace("[Intake]", "").trim())}</div>` : ""}
          </div>` : ""}

          ${playableRecs.length ? `
          <div class="ma-audio-list">
            ${playableRecs.map((rec) => {
              const dirLow = String(rec?.direction || "").toLowerCase();
              const dirLabel = dirLow.includes("out") ? "Out" : dirLow.includes("in") ? "In" : "Call";
              const dirClass = dirLow.includes("out") ? "ma-rec-out" : "ma-rec-in";
              const recTime = formatShortDateTime(rec?.started_at || rec?.created_at || rec?.updated_at);
              const recDur = formatCallDuration(rec?.duration);
              const recUrl = String(rec.recording_url).trim();
              return `
            <div class="ma-audio-box">
              <div class="ma-audio-meta">
                <span class="ma-audio-icon">🎙</span>
                <span class="ma-rec-dir ${dirClass}">${esc(dirLabel)}</span>
                <span class="ma-rec-time">${esc(recTime)}</span>
                <span class="ma-audio-dur">${esc(recDur)}</span>
              </div>
              <audio class="sar-audio-player ma-audio-el" controls preload="none" src="${esc(recUrl)}"></audio>
            </div>`;
            }).join("")}
          </div>` : ""}

          <div class="ma-actions">
            <a class="sar-btn sar-btn-sm sar-btn-dial ma-act-btn" href="tel:+91${esc(p10)}">📞 Call</a>
            <button class="sar-btn sar-btn-sm sar-btn-wa ma-act-btn ma-act-wa" data-phone="${esc(p10)}" data-name="${esc(l.patient_name || "Patient")}" data-hosp="${hCode}">💬 WhatsApp</button>
            <button class="sar-btn sar-btn-sm ma-act-btn ma-act-rem" data-phone="${esc(p10)}" data-rem-tab="${remTabTarget}" data-hosp="${hCode}" style="background:#fef3c7;border-color:#fcd34d;color:#92400e;">🔔 Reminder</button>
            <button class="sar-btn sar-btn-sm sar-btn-primary ma-act-btn ma-act-edit" data-id="${esc(l.id)}">✏ Quick Update</button>
          </div>
        </article>`;
      }).join("")
    : `<div class="content-card ma-empty-state"><div class="ma-empty-icon">📭</div><div class="ma-empty-title">No matching Meta Ads leads</div><div class="ma-empty-sub">Try clearing your filter or click <strong>📥 Import Excel / CSV</strong> to upload leads.</div></div>`;

  const editModalHtml = editLead ? `
    <div class="content-card ma-drawer-card">
      <div class="ma-drawer-head">
        <div>
          <span class="ma-drawer-kicker">Quick Update</span>
          <h3 class="ma-drawer-title">${esc(editLead.patient_name || "Meta Lead")} <span class="ma-phone-mono">(${esc(core10(editLead.primary_phone))})</span></h3>
        </div>
        <button id="maEditClose" class="sar-btn sar-btn-sm ma-pill-btn">✕ Close</button>
      </div>
      <div class="ma-drawer-grid">
        <label class="ma-field"><span>Lead Status</span><input id="maEdStatus" class="hummatic-input" placeholder="e.g. Follow-up, Booked" value="${esc(editLead.lead_status || "")}" /></label>
        <label class="ma-field"><span>Treatment Interested</span><input id="maEdTreat" class="hummatic-input" placeholder="e.g. IVF, IUI, Laparoscopy" value="${esc(editLead.treatment || "")}" /></label>
        <label class="ma-field"><span>City</span><input id="maEdCity" class="hummatic-input" placeholder="City" value="${esc(editLead.city || "")}" /></label>
        <label class="ma-field"><span>Age</span><input id="maEdAge" type="number" class="hummatic-input" placeholder="Age" value="${esc(editLead.age || "")}" /></label>
        <label class="ma-field"><span>Years of Marriage</span><input id="maEdMarried" class="hummatic-input" placeholder="e.g. 3 yrs" value="${esc(editLead.years_of_marriage || "")}" /></label>
        <label class="ma-field"><span>Consultation Date</span><input id="maEdConsult" type="date" class="hummatic-input" title="Consultation Date" value="${editLead.consultation_date ? String(editLead.consultation_date).slice(0, 10) : ""}" /></label>
        <label class="ma-field"><span>Follow-up Date</span><input id="maEdFollowup" type="date" class="hummatic-input" title="Follow-up Date" value="${editLead.next_followup_at ? String(editLead.next_followup_at).slice(0, 10) : ""}" /></label>
        <label class="ma-field"><span>Next Action</span><input id="maEdNextAct" class="hummatic-input" placeholder="Next Action" value="${esc(editLead.next_action || "")}" /></label>
        <label class="ma-field"><span>Conversion Status</span><input id="maEdConv" class="hummatic-input" placeholder="Yes / No / IVF" value="${esc(editLead.conversion_status || "")}" /></label>
      </div>
      <label class="ma-field" style="margin-top:10px;">
        <span>Patient Response / Notes</span>
        <textarea id="maEdResp" class="hummatic-textarea" rows="2" placeholder="Record call outcome or remarks...">${esc(editLead.patient_response || "")}</textarea>
      </label>
      <div class="ma-drawer-foot">
        <button id="maEditSave" class="sar-btn sar-btn-primary" data-id="${esc(editLead.id)}">💾 Save Update</button>
        <button type="button" class="sar-btn ma-act-rem" data-phone="${esc(core10(editLead.primary_phone))}" data-rem-tab="followup" data-hosp="${esc(String(editLead.hospital_code || "SMH").toUpperCase())}" style="background:#fef3c7;border-color:#fcd34d;color:#92400e;">🔔 Open in Reminders</button>
        <button id="maEditCancel" class="sar-btn">Cancel</button>
      </div>
    </div>` : "";

  const calledPct = totalMeta ? Math.round((calledCount / totalMeta) * 100) : 0;
  const convPct = totalMeta ? Math.round((convertedCount / totalMeta) * 100) : 0;

  return `
  <section class="ma-panel">
    <style id="ma-ui-styles">
      .ma-panel { display: flex; flex-direction: column; gap: 14px; }
      .ma-toolbar {
        display: flex; flex-wrap: wrap; gap: 10px;
        justify-content: space-between; align-items: center;
        background: rgba(255,255,255,0.82);
        backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
        border: 1px solid rgba(148,163,184,0.24);
        border-radius: 14px; padding: 10px 12px;
        box-shadow: 0 2px 10px rgba(15,23,42,0.04);
      }
      .ma-toolbar-left, .ma-toolbar-right {
        display: flex; flex-wrap: wrap; gap: 6px; align-items: center;
      }
      .ma-branch-select { width: 178px; border-radius: 999px; font-size: 12.5px; font-weight: 600; padding: 6px 12px; }
      .ma-branch-lock { padding: 6px 12px; font-size: 12px; border-radius: 999px; }
      .ma-chip-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
      .ma-chip {
        border-radius: 999px !important; padding: 5px 12px !important;
        font-size: 12px !important; font-weight: 600 !important;
        border: 1px solid rgba(148,163,184,0.32) !important;
        background: #f8fafc !important; color: #334155 !important;
        transition: all 0.16s ease !important;
        cursor: pointer; white-space: nowrap;
      }
      .ma-chip:hover { border-color: #0d9488 !important; color: #0f766e !important; background: #f0fdfa !important; }
      .ma-chip.active {
        background: linear-gradient(135deg, #0f766e, #0891b2) !important;
        border-color: transparent !important; color: #ffffff !important;
        box-shadow: 0 3px 10px rgba(13,148,136,0.26);
      }
      .ma-chip-count { opacity: 0.85; font-variant-numeric: tabular-nums; margin-left: 2px; }
      .ma-search-wrap { position: relative; display: flex; align-items: center; }
      .ma-search-icon { position: absolute; left: 10px; font-size: 12px; color: #64748b; pointer-events: none; }
      .ma-search-input {
        width: 210px; max-width: 100%; border-radius: 999px !important;
        padding: 6px 28px 6px 28px !important; font-size: 12.5px !important;
        background: #f8fafc !important; border: 1px solid rgba(148,163,184,0.34) !important;
      }
      .ma-search-input:focus { background: #ffffff !important; border-color: #0891b2 !important; outline: none; box-shadow: 0 0 0 3px rgba(8,145,178,0.12); }
      .ma-search-clear {
        position: absolute; right: 6px; border: none; background: transparent;
        color: #64748b; font-size: 12px; cursor: pointer; padding: 2px 5px; border-radius: 999px;
      }
      .ma-search-clear:hover { background: #e2e8f0; color: #0f172a; }
      .ma-kpi-strip {
        display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
        gap: 10px; margin: 0 !important;
      }
      .ma-kpi-strip .sar-kpi-card {
        background: rgba(255,255,255,0.9);
        backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
        border: 1px solid rgba(148,163,184,0.22);
        border-radius: 12px; padding: 12px 14px;
        border-top: 3px solid #94a3b8; border-left: none;
        box-shadow: 0 2px 8px rgba(15,23,42,0.035);
        transition: transform 0.16s ease, box-shadow 0.16s ease;
      }
      .ma-kpi-strip .sar-kpi-card:hover { transform: translateY(-2px); box-shadow: 0 8px 18px rgba(15,23,42,0.07); }
      .ma-kpi-strip .sar-kpi-card.in { border-top-color: #6366f1; }
      .ma-kpi-strip .sar-kpi-card.out { border-top-color: #0284c7; }
      .ma-kpi-strip .sar-kpi-card.done { border-top-color: #0d9488; }
      .ma-kpi-strip .sar-kpi-card.fup { border-top-color: #d97706; }
      .ma-kpi-strip .sar-kpi-card.miss { border-top-color: #16a34a; }
      .ma-kpi-strip .sar-kpi-label { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: #64748b; }
      .ma-kpi-strip .sar-kpi-val { font-size: 22px; font-weight: 800; color: #0f172a; font-variant-numeric: tabular-nums; margin-top: 2px; line-height: 1.2; }
      .ma-kpi-strip .sar-kpi-sub { font-size: 11.5px; color: #64748b; margin-top: 2px; }
      .ma-import-card {
        border: 1px solid rgba(8,145,178,0.28); border-top: 3px solid #0891b2;
        border-radius: 14px; padding: 14px 16px;
        background: linear-gradient(180deg, rgba(240,249,255,0.72), rgba(255,255,255,0.96));
        box-shadow: 0 6px 20px rgba(8,145,178,0.08);
      }
      .ma-card-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
      .ma-card-title { margin: 0; font-size: 13.5px; font-weight: 700; color: #0f172a; }
      .ma-import-sub { font-size: 12px; color: #475569; margin: 0 0 10px; line-height: 1.45; }
      .ma-import-controls { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 10px; }
      .ma-file-label {
        display: inline-flex; align-items: center; gap: 8px;
        padding: 6px 12px; border-radius: 10px;
        background: #ffffff; border: 1px dashed rgba(8,145,178,0.45);
        font-size: 12px; color: #0f172a; cursor: pointer;
      }
      .ma-drawer-card {
        border: 1.5px solid #0891b2; border-radius: 14px; padding: 16px;
        background: linear-gradient(180deg, #f0fdfa 0%, #ffffff 34%);
        box-shadow: 0 10px 26px rgba(8,145,178,0.12);
      }
      .ma-drawer-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; margin-bottom: 12px; }
      .ma-drawer-kicker { display: inline-block; font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: #0f766e; margin-bottom: 2px; }
      .ma-drawer-title { margin: 0; font-size: 15.5px; font-weight: 700; color: #0f172a; }
      .ma-drawer-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; }
      .ma-field { display: flex; flex-direction: column; gap: 4px; font-size: 11.5px; font-weight: 600; color: #475569; }
      .ma-field .hummatic-input, .ma-field .hummatic-textarea { font-weight: 500; color: #0f172a; border-radius: 9px; }
      .ma-drawer-foot { margin-top: 12px; display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
      .ma-insights-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; }
      .ma-insight-card {
        padding: 14px; border-radius: 14px;
        background: rgba(255,255,255,0.88);
        border: 1px solid rgba(148,163,184,0.22);
        box-shadow: 0 2px 10px rgba(15,23,42,0.035);
      }
      .ma-table-wrap { overflow-x: auto; -webkit-overflow-scrolling: touch; }
      .ma-score-table { font-size: 12px; margin: 0; min-width: 320px; }
      .ma-score-table th { font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.04em; color: #64748b; }
      .ma-score-table td { font-variant-numeric: tabular-nums; }
      .ma-tag-group { display: flex; flex-direction: column; gap: 8px; margin-top: 4px; }
      .ma-tag-label { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: #64748b; margin-bottom: 4px; }
      .ma-tag-list { display: flex; flex-wrap: wrap; gap: 6px; }
      .ma-tag-pill {
        display: inline-flex; align-items: center; gap: 5px;
        padding: 3px 9px; border-radius: 999px; font-size: 11.5px; font-weight: 600;
        background: #f1f5f9; color: #1e293b; border: 1px solid #e2e8f0;
      }
      .ma-tag-pill strong { color: #0f766e; font-variant-numeric: tabular-nums; }
      .ma-leads-list { display: flex; flex-direction: column; gap: 10px; }
      .ma-lead-card {
        padding: 14px 16px; margin: 0; border-radius: 14px;
        background: rgba(255,255,255,0.92);
        backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
        border: 1px solid rgba(148,163,184,0.24);
        border-left: 4px solid #0d9488;
        box-shadow: 0 2px 10px rgba(15,23,42,0.035);
        transition: transform 0.16s ease, box-shadow 0.16s ease, border-color 0.16s ease;
      }
      .ma-lead-card:hover { transform: translateY(-1px); box-shadow: 0 8px 20px rgba(15,23,42,0.07); }
      .ma-lead-card.ma-branch-smh { border-left-color: #6366f1; }
      .ma-lead-card.ma-branch-shh { border-left-color: #0d9488; }
      .ma-lead-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; flex-wrap: wrap; }
      .ma-lead-title-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .ma-lead-name { font-size: 15px; font-weight: 700; color: #0f172a; }
      .ma-lead-id { font-size: 11px; color: #64748b; font-family: var(--font-mono, monospace); background: #f1f5f9; padding: 1px 6px; border-radius: 6px; }
      .ma-lead-sub { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; font-size: 12px; color: #475569; margin-top: 4px; }
      .ma-phone-mono { font-family: var(--font-mono, monospace); font-weight: 700; color: #0f172a; letter-spacing: 0.01em; }
      .ma-dot { color: #94a3b8; }
      .ma-lead-badges { display: flex; gap: 5px; flex-wrap: wrap; align-items: center; }
      .ma-info-grid {
        display: grid; grid-template-columns: repeat(auto-fit, minmax(132px, 1fr));
        gap: 8px; margin-top: 10px; padding: 9px 10px;
        background: #f8fafc; border: 1px solid #eef2f6; border-radius: 10px;
      }
      .ma-info-cell { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
      .ma-info-label { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: #64748b; }
      .ma-info-val { font-size: 12px; font-weight: 600; color: #1e293b; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .ma-note-box {
        display: flex; flex-direction: column; gap: 3px;
        font-size: 12px; color: #334155;
        background: #fffbeb; border: 1px solid #fde68a;
        border-radius: 10px; padding: 7px 10px; margin-top: 9px;
      }
      .ma-note-k { font-weight: 700; color: #92400e; }
      .ma-audio-list { display: flex; flex-direction: column; gap: 6px; margin-top: 9px; }
      .ma-audio-box {
        margin-top: 9px; padding: 8px 11px; border-radius: 10px;
        background: linear-gradient(90deg, #f0fdfa, #f8fafc);
        border: 1px solid #99f6e4;
        display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
      }
      .ma-audio-list .ma-audio-box { margin-top: 0; }
      .ma-audio-meta { display: inline-flex; align-items: center; gap: 6px; font-size: 11.5px; font-weight: 700; color: #0f766e; white-space: nowrap; flex-wrap: wrap; }
      .ma-rec-dir { padding: 1px 6px; border-radius: 999px; font-size: 10.5px; font-weight: 700; }
      .ma-rec-in { background: #dcfce7; color: #166534; }
      .ma-rec-out { background: #dbeafe; color: #1e40af; }
      .ma-rec-time { color: #334155; font-weight: 600; font-size: 11px; font-variant-numeric: tabular-nums; }
      .ma-audio-dur { background: #ccfbf1; color: #115e59; padding: 1px 6px; border-radius: 999px; font-size: 10.5px; font-variant-numeric: tabular-nums; }
      .ma-audio-el { height: 30px; flex: 1; min-width: 190px; max-width: 320px; }
      .ma-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 11px; }
      .ma-act-btn {
        min-height: 34px; padding: 6px 13px !important; border-radius: 10px !important;
        font-weight: 600 !important; font-size: 12.5px !important;
        display: inline-flex; align-items: center; justify-content: center; gap: 5px;
        text-decoration: none;
      }
      .ma-empty-state { text-align: center; padding: 2.5rem 1.5rem; color: #475569; border-radius: 14px; }
      .ma-empty-icon { font-size: 28px; margin-bottom: 6px; }
      .ma-empty-title { font-size: 14px; font-weight: 700; color: #0f172a; margin-bottom: 4px; }
      .ma-empty-sub { font-size: 12.5px; color: #64748b; }
      .ma-list-meta { font-size: 11.5px; font-weight: 600; color: #64748b; display: flex; justify-content: space-between; align-items: center; padding: 0 2px; }
      .ma-btn-round { border-radius: 10px !important; font-weight: 600 !important; }
      @media (max-width: 640px) {
        .ma-toolbar { padding: 10px; }
        .ma-toolbar-left, .ma-toolbar-right { width: 100%; }
        .ma-branch-select, .ma-search-wrap, .ma-search-input { width: 100%; }
        .ma-kpi-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .ma-kpi-strip .sar-kpi-card:last-child { grid-column: span 2; }
        .ma-info-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .ma-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
        .ma-act-btn { padding: 7px 6px !important; font-size: 12px !important; }
        .ma-audio-el { max-width: 100%; width: 100%; }
      }
    </style>

    <div class="ma-toolbar">
      <div class="ma-toolbar-left">
        ${lockedBranch
          ? `<span class="tenant-pill ${lockedBranch === "SMH" ? "smh" : "shh"} ma-branch-lock">${lockedBranch === "SMH" ? "SMH — Mysore" : "SHH — Hassan"}</span>`
          : `<select id="maBranchFilter" class="hummatic-select ma-branch-select">
              <option value="ALL" ${_metaState.branchFilter === "ALL" ? "selected" : ""}>All Santasa (SMH + SHH)</option>
              <option value="SMH" ${_metaState.branchFilter === "SMH" ? "selected" : ""}>SMH — Mysore</option>
              <option value="SHH" ${_metaState.branchFilter === "SHH" ? "selected" : ""}>SHH — Hassan</option>
            </select>`}
        <select id="maMonthFilter" class="hummatic-select ma-branch-select" style="width:auto;min-width:172px;" aria-label="Filter by month">
          <option value="ALL" ${_metaState.monthFilter === "ALL" ? "selected" : ""}>All Months (${allBranchMetaLeads.length})</option>
          ${monthsAvailable.map((m) => `<option value="${esc(m)}" ${_metaState.monthFilter === m ? "selected" : ""}>${esc(formatMonthLabel(m))}</option>`).join("")}
        </select>
        <div class="ma-chip-row" role="tablist" aria-label="Filter Meta leads by bucket">
          <button type="button" class="sar-tab-btn ma-chip ${_metaState.chipFilter === "all" ? "active" : ""}" data-ma-chip="all">All <span class="ma-chip-count">(${totalMeta})</span></button>
          <button type="button" class="sar-tab-btn ma-chip ${_metaState.chipFilter === "interested" ? "active" : ""}" data-ma-chip="interested">🔥 Interested <span class="ma-chip-count">(${bucketCounts.interested})</span></button>
          <button type="button" class="sar-tab-btn ma-chip ${_metaState.chipFilter === "taken_time" ? "active" : ""}" data-ma-chip="taken_time">⏳ Taken Time <span class="ma-chip-count">(${bucketCounts.taken_time})</span></button>
          <button type="button" class="sar-tab-btn ma-chip ${_metaState.chipFilter === "not_answering" ? "active" : ""}" data-ma-chip="not_answering">📵 Not Answering <span class="ma-chip-count">(${bucketCounts.not_answering})</span></button>
          <button type="button" class="sar-tab-btn ma-chip ${_metaState.chipFilter === "busy" ? "active" : ""}" data-ma-chip="busy">📞 Busy <span class="ma-chip-count">(${bucketCounts.busy})</span></button>
          <button type="button" class="sar-tab-btn ma-chip ${_metaState.chipFilter === "unreachable" ? "active" : ""}" data-ma-chip="unreachable">📴 Unreachable <span class="ma-chip-count">(${bucketCounts.unreachable})</span></button>
          <button type="button" class="sar-tab-btn ma-chip ${_metaState.chipFilter === "converted" ? "active" : ""}" data-ma-chip="converted">✅ Converted <span class="ma-chip-count">(${bucketCounts.converted})</span></button>
          <button type="button" class="sar-tab-btn ma-chip ${_metaState.chipFilter === "not_interested" ? "active" : ""}" data-ma-chip="not_interested">❌ Not Interested <span class="ma-chip-count">(${bucketCounts.not_interested})</span></button>
          <button type="button" class="sar-tab-btn ma-chip ${_metaState.chipFilter === "pending" ? "active" : ""}" data-ma-chip="pending">⚠️ Pending <span class="ma-chip-count">(${bucketCounts.pending})</span></button>
          <button type="button" class="sar-tab-btn ma-chip ${_metaState.chipFilter === "uncalled" ? "active" : ""}" data-ma-chip="uncalled">Unrecorded Call <span class="ma-chip-count">(${uncalledCount})</span></button>
        </div>
      </div>
      <div class="ma-toolbar-right">
        <div class="ma-search-wrap">
          <span class="ma-search-icon" aria-hidden="true">🔍</span>
          <input id="maSearchInput" type="search" class="hummatic-input ma-search-input" placeholder="Search name, phone, city..." value="${esc(_metaState.search || "")}" autocomplete="off" />
          <button id="maSearchClear" type="button" class="ma-search-clear ${_metaState.search ? "" : "hidden"}" aria-label="Clear search">✕</button>
        </div>
        <button type="button" id="maToggleReportsBtn" class="sar-btn ma-btn-round" style="background:#f1f5f9;border-color:#cbd5e1;color:#0f172a;">${_metaState.showReports ? "📊 Hide Reports" : "📊 Show Reports"}</button>
        <button type="button" id="maAutoQueueRemBtn" class="sar-btn ma-btn-round" style="background:#fef3c7;border-color:#fcd34d;color:#92400e;" title="Queue Interested, Taken Time, Busy &amp; Not Answering leads into Reminders">🔁 Auto-Queue Follow-ups (${recoverableCount})</button>
        <button type="button" id="maToggleImportBtn" class="sar-btn sar-btn-primary ma-btn-round">📥 Import Excel / CSV</button>
        <button type="button" id="maExportCsvBtn" class="sar-btn ma-btn-round">⬇ Export 15-Col CSV</button>
      </div>
    </div>

    <div id="maImportBox" class="content-card ma-import-card ${_metaState.showImporter ? "" : "hidden"}">
      <div class="ma-card-head">
        <h3 class="ma-card-title">📥 Import Santasa Meta Ads Sheet <span style="font-weight:500;color:#64748b;">(SMH / SHH Only — Zero Duplicates)</span></h3>
      </div>
      <p class="ma-import-sub">Upload a <code>.csv</code> file or copy-paste directly from Excel / Google Sheets (supports all 15 columns including <em>Patient Responce</em> &amp; <em>Coversion</em>).</p>
      <div class="ma-import-controls">
        <select id="maImportBranch" class="hummatic-select" style="width:230px;border-radius:9px;">
          <option value="AUTO">Auto-Route by City (SMH / SHH)</option>
          <option value="SMH">Force SMH — Mysore (round-robin)</option>
          <option value="SHH">Force SHH — Hassan</option>
        </select>
        <label class="ma-file-label">
          <span>📎 Choose CSV / TSV</span>
          <input type="file" id="maImportFile" accept=".csv,.tsv,.txt" style="font-size:12px;max-width:190px;" />
        </label>
      </div>
      <textarea id="maImportPaste" class="hummatic-textarea" rows="4" placeholder="Paste rows with headers from Excel / Google Sheets here..." style="border-radius:10px;font-family:var(--font-mono,monospace);font-size:12px;"></textarea>
      <div class="ma-drawer-foot">
        <button id="maRunImportBtn" class="sar-btn sar-btn-primary ma-btn-round">🚀 Import Leads Now</button>
        <button id="maCloseImportBtn" class="sar-btn ma-btn-round">Cancel</button>
        <span id="maImportStatus" style="font-size:12px;font-weight:600;color:#0f766e;"></span>
      </div>
    </div>

    <div class="sar-kpi-grid ma-kpi-strip">
      <div class="sar-kpi-card in"><div class="sar-kpi-label">Meta Leads</div><div class="sar-kpi-val">${totalMeta}</div><div class="sar-kpi-sub">${lockedBranch ? lockedBranch : "SHH + SMH"}</div></div>
      <div class="sar-kpi-card out"><div class="sar-kpi-label">Called</div><div class="sar-kpi-val">${calledCount}</div><div class="sar-kpi-sub">${calledPct}% attempted</div></div>
      <div class="sar-kpi-card done"><div class="sar-kpi-label">Connected / Rec</div><div class="sar-kpi-val">${connectedCount} / ${recordedCount}</div><div class="sar-kpi-sub">With audio</div></div>
      <div class="sar-kpi-card fup"><div class="sar-kpi-label">Consult Booked</div><div class="sar-kpi-val">${bookedCount}</div><div class="sar-kpi-sub">Scheduled</div></div>
      <div class="sar-kpi-card miss"><div class="sar-kpi-label">Converted</div><div class="sar-kpi-val">${convertedCount}</div><div class="sar-kpi-sub">${convPct}% conversion</div></div>
    </div>

    ${editModalHtml}

    <div id="maReportsSection" class="${_metaState.showReports ? "" : "hidden"}" style="display:${_metaState.showReports ? "flex" : "none"};flex-direction:column;gap:14px;">
    <div class="content-card ma-insight-card" style="padding:14px 16px;">
      <div class="ma-card-head">
        <h3 class="ma-card-title">📊 Monthly Report Matrix <span style="font-weight:500;color:#64748b;">(Jul–Dec 2026)</span></h3>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
          <span class="ma-tag-pill">SMH Mysore: <strong>${centerMap.SMH.total}</strong> (${centerMap.SMH.conv} conv)</span>
          <span class="ma-tag-pill">SHH Hassan: <strong>${centerMap.SHH.total}</strong> (${centerMap.SHH.conv} conv)</span>
          <button id="maExportMonthlyBtn" class="sar-btn sar-btn-sm ma-btn-round">⬇ Monthly CSV</button>
        </div>
      </div>
      <div class="ma-table-wrap">
        <table class="hummatic-table ma-score-table" style="min-width:640px;">
          <thead>
            <tr>
              <th>Month</th><th>Total</th><th>Converted</th><th>Conv %</th>
              <th>Interested</th><th>Recoverable</th><th>Not Int.</th><th>Unreachable</th><th>Pending</th>
            </tr>
          </thead>
          <tbody>
            ${monthlyRows.map((r) => {
              const recov = r.interested + r.taken_time + r.not_answering + r.busy;
              const pct = r.total ? ((r.converted / r.total) * 100).toFixed(1) : "0.0";
              return `<tr>
                <td><strong>${esc(formatMonthLabel(r.month))}</strong></td>
                <td>${r.total}</td>
                <td><strong style="color:#15803d;">${r.converted}</strong></td>
                <td>${pct}%</td>
                <td>${r.interested}</td>
                <td style="color:#b45309;"><strong>${recov}</strong></td>
                <td>${r.not_interested}</td>
                <td>${r.unreachable}</td>
                <td>${r.pending}</td>
              </tr>`;
            }).join("")}
          </tbody>
        </table>
      </div>
    </div>

    <div class="ma-insights-grid">
      <div class="content-card ma-insight-card">
        <div class="ma-card-head">
          <h3 class="ma-card-title">🏆 Individual Telecaller Performance &amp; Conversion</h3>
          <button id="maExportTelecallerBtn" class="sar-btn sar-btn-sm ma-btn-round">⬇ Scorecard CSV</button>
        </div>
        ${leaderboardRows.length
          ? `<div class="ma-table-wrap"><table class="hummatic-table ma-score-table" style="min-width:520px;"><thead><tr><th>Telecaller</th><th>Assigned</th><th>Pending</th><th>Interested</th><th>Follow-up</th><th>Converted</th><th>Conv %</th><th>Share</th></tr></thead><tbody>${leaderboardRows.map((r) => {
              const cPct = r.assigned ? ((r.converted / r.assigned) * 100).toFixed(1) : "0.0";
              const share = Math.round((r.converted / totalConvForShare) * 100);
              return `<tr>
                <td><strong>${esc(r.exec)}</strong></td>
                <td>${r.assigned}</td>
                <td>${r.pending}</td>
                <td>${r.interested}</td>
                <td>${r.followup}</td>
                <td><strong style="color:#15803d;">${r.converted}</strong></td>
                <td>
                  <div style="display:flex;align-items:center;gap:6px;">
                    <div style="width:44px;height:6px;border-radius:999px;background:#e2e8f0;overflow:hidden;"><div style="width:${Math.min(100, parseFloat(cPct) * 8)}%;height:100%;background:linear-gradient(90deg,#0d9488,#16a34a);"></div></div>
                    <span>${cPct}%</span>
                  </div>
                </td>
                <td>${share}%</td>
              </tr>`;
            }).join("")}</tbody></table></div>`
          : `<div style="font-size:12px;color:#94a3b8;">No leads assigned yet.</div>`}
      </div>
      <div class="content-card ma-insight-card">
        <div class="ma-card-head"><h3 class="ma-card-title">📍 Top Cities &amp; Converting Markets</h3></div>
        <div class="ma-tag-group">
          <div>
            <div class="ma-tag-label">Top Lead Cities</div>
            <div class="ma-tag-list">${topCities.map(([k, v]) => `<span class="ma-tag-pill">${esc(k)} <strong>${v}</strong></span>`).join("") || `<span style="font-size:12px;color:#94a3b8;">—</span>`}</div>
          </div>
          <div>
            <div class="ma-tag-label">Top Converting Cities</div>
            <div class="ma-tag-list">${topConvertingCities.map(([k, v]) => `<span class="ma-tag-pill" style="background:#f0fdf4;border-color:#bbf7d0;">${esc(k)} <strong style="color:#15803d;">${v}</strong></span>`).join("") || `<span style="font-size:12px;color:#94a3b8;">—</span>`}</div>
          </div>
          <div>
            <div class="ma-tag-label">Treatments</div>
            <div class="ma-tag-list">${topTreatments.map(([k, v]) => `<span class="ma-tag-pill">${esc(k)} <strong>${v}</strong></span>`).join("") || `<span style="font-size:12px;color:#94a3b8;">—</span>`}</div>
          </div>
        </div>
      </div>
    </div>
    </div>

    <div id="maLeadsAnchor" class="ma-list-meta">
      <span id="maVisibleCount">Showing ${Math.min(displayed.length, 100)} of ${displayed.length} lead${displayed.length === 1 ? "" : "s"}</span>
      ${displayed.length > 100 ? `<span>Latest 100 displayed</span>` : ""}
    </div>

    <div class="ma-leads-list">${cardsHtml}</div>
  </section>`;
}

export function bindMetaAdsEvents(bodyEl, { leads = [], calls = [], forcedBranch = null, onRefresh, onToast, onWhatsApp, onOpenReminders }) {
  const lockedBranch = forcedBranch && (forcedBranch === "SHH" || forcedBranch === "SMH") ? forcedBranch : null;
  const notify = (msg, type = "info") => (onToast ? onToast(msg, type) : console.log(msg));

  bodyEl.querySelector("#maBranchFilter")?.addEventListener("change", (e) => {
    _metaState.branchFilter = e.target.value || "ALL";
    if (onRefresh) onRefresh(false);
  });

  bodyEl.querySelector("#maMonthFilter")?.addEventListener("change", (e) => {
    _metaState.monthFilter = e.target.value || "ALL";
    if (onRefresh) onRefresh(false);
  });

  bodyEl.querySelectorAll(".ma-act-rem").forEach((btn) => {
    btn.addEventListener("click", () => {
      const payload = {
        phone: btn.getAttribute("data-phone"),
        tab: btn.getAttribute("data-rem-tab") || "followup",
        hospitalCode: btn.getAttribute("data-hosp") || lockedBranch || "SMH",
      };
      if (onOpenReminders) {
        onOpenReminders(payload);
      } else if (typeof window.openRemindersForLead === "function") {
        window.openRemindersForLead(payload);
      } else {
        window.location.hash = "#/reminders";
      }
    });
  });

  bodyEl.querySelector("#maToggleReportsBtn")?.addEventListener("click", () => {
    _metaState.showReports = !_metaState.showReports;
    if (onRefresh) onRefresh(false);
  });

  bodyEl.querySelector("#maAutoQueueRemBtn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const origText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "⏳ Queuing...";
    try {
      const branchScope = lockedBranch || (_metaState.branchFilter === "ALL" ? null : _metaState.branchFilter);
      const targetLeads = (leads || [])
        .filter(isSantasaLead)
        .filter(isMetaLead)
        .filter((l) => !branchScope || String(l.hospital_code || "").toUpperCase() === branchScope)
        .filter((l) => _metaState.monthFilter === "ALL" || getMonthKey(l.created_at) === _metaState.monthFilter)
        .filter((l) => RECOVERABLE_BUCKETS.has(classifyLeadBucket(l)));

      if (!targetLeads.length) {
        notify("No recoverable leads in current view to queue.", "info");
        return;
      }
      const { data: existingRows } = await supabase
        .from("reminders")
        .select("hospital_code, phone_number")
        .in("hospital_code", branchScope ? [branchScope] : ["SMH", "SHH"])
        .eq("reminder_type", "followup")
        .eq("status", "pending")
        .limit(5000);

      const existing = new Set((existingRows || []).map((r) => `${r.hospital_code}::${core10(r.phone_number)}`));
      const nowIso = new Date().toISOString();
      const dueDefault = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
      const toInsert = [];
      for (const l of targetLeads) {
        const hc = String(l.hospital_code || "SMH").toUpperCase();
        const p10 = core10(l.primary_phone || l.normalized_phone);
        if (!p10 || existing.has(`${hc}::${p10}`)) continue;
        existing.add(`${hc}::${p10}`);
        const b = bucketLabel(classifyLeadBucket(l));
        toInsert.push({
          id: `rem-auto-${hc.toLowerCase()}-${l.external_lead_id ? String(l.external_lead_id).toLowerCase() : p10}-${Date.now().toString(36).slice(-4)}`,
          hospital_id: hc === "SHH" ? "hosp-shh-fd72cfcc" : "hosp-smh-42546563",
          hospital_code: hc,
          lead_id: l.id,
          phone_number: p10,
          patient_name: l.patient_name || `Meta Lead (${p10})`,
          reminder_type: "followup",
          status: "pending",
          due_at: l.next_followup_at || dueDefault,
          notes: `[${b}] ${l.external_lead_id || ""}${l.telecalling_name ? ` • Telecaller: ${l.telecalling_name}` : ""}${l.next_action ? ` • Next: ${l.next_action}` : ""}`.trim(),
          created_at: nowIso,
          updated_at: nowIso,
        });
      }
      if (!toInsert.length) {
        notify("All recoverable leads are already queued in Reminders!", "success");
        return;
      }
      for (let i = 0; i < toInsert.length; i += 200) {
        const { error } = await supabase.from("reminders").insert(toInsert.slice(i, i + 200));
        if (error) throw error;
      }
      notify(`Queued ${toInsert.length} follow-up reminders!`, "success");
      if (onRefresh) onRefresh(false);
    } catch (err) {
      notify(`Auto-queue failed: ${err.message || err}`, "error");
    } finally {
      btn.disabled = false;
      btn.textContent = origText;
    }
  });

  bodyEl.querySelector("#maExportMonthlyBtn")?.addEventListener("click", () => {
    const branchScope = lockedBranch || _metaState.branchFilter;
    const rows = (leads || []).filter(isSantasaLead).filter(isMetaLead)
      .filter((l) => branchScope === "ALL" || String(l.hospital_code || "").toUpperCase() === branchScope);
    const map = new Map();
    rows.forEach((l) => {
      const mk = getMonthKey(l.created_at);
      if (!map.has(mk)) map.set(mk, { month: mk, total: 0, converted: 0, interested: 0, taken_time: 0, not_answering: 0, busy: 0, unreachable: 0, not_interested: 0, pending: 0 });
      const r = map.get(mk);
      r.total++;
      const b = classifyLeadBucket(l);
      r[b] = (r[b] || 0) + 1;
    });
    const headers = ["Month", "Total", "Converted", "Conv %", "Interested", "Taken Time", "Not Answering", "Busy", "Recoverable Total", "Not Interested", "Unreachable", "Pending"];
    const lines = [headers.join(",")];
    Array.from(map.values()).sort((a, b) => a.month.localeCompare(b.month)).forEach((r) => {
      const recov = r.interested + r.taken_time + r.not_answering + r.busy;
      const pct = r.total ? ((r.converted / r.total) * 100).toFixed(1) : "0.0";
      lines.push([formatMonthLabel(r.month), r.total, r.converted, `${pct}%`, r.interested, r.taken_time, r.not_answering, r.busy, recov, r.not_interested, r.unreachable, r.pending].map(csvCell).join(","));
    });
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `santasa-monthly-report-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    notify("Downloaded Monthly Report CSV", "success");
  });

  bodyEl.querySelector("#maExportTelecallerBtn")?.addEventListener("click", () => {
    const branchScope = lockedBranch || _metaState.branchFilter;
    const rows = (leads || []).filter(isSantasaLead).filter(isMetaLead)
      .filter((l) => branchScope === "ALL" || String(l.hospital_code || "").toUpperCase() === branchScope)
      .filter((l) => _metaState.monthFilter === "ALL" || getMonthKey(l.created_at) === _metaState.monthFilter);
    const map = new Map();
    const ensure = (n) => {
      if (!map.has(n)) map.set(n, { exec: n, assigned: 0, contacted: 0, pending: 0, interested: 0, followup: 0, converted: 0, not_interested: 0, unreachable: 0 });
      return map.get(n);
    };
    rows.forEach((l) => {
      const exec = normalizeTelecallerName(l.telecalling_name || l.assigned_to_email);
      const r = ensure(exec);
      const b = classifyLeadBucket(l);
      r.assigned++;
      if (b === "pending") r.pending++; else r.contacted++;
      if (b === "interested") r.interested++;
      if (RECOVERABLE_BUCKETS.has(b)) r.followup++;
      if (b === "not_interested") r.not_interested++;
      if (b === "unreachable") r.unreachable++;
      if (b === "converted") {
        const owner = extractConvBy(l);
        if (owner) ensure(owner).converted++; else r.converted++;
      }
    });
    const list = Array.from(map.values()).sort((a, b) => b.converted - a.converted || b.assigned - a.assigned);
    const totalConv = Math.max(1, list.reduce((s, x) => s + x.converted, 0));
    const headers = ["Telecaller", "Assigned", "Contacted", "Pending", "Interested", "Follow-up Queue", "Not Interested", "Unreachable", "Converted", "Conv %", "Share of Conversions %"];
    const lines = [headers.join(",")];
    list.forEach((r) => {
      const pct = r.assigned ? ((r.converted / r.assigned) * 100).toFixed(1) : "0.0";
      const share = ((r.converted / totalConv) * 100).toFixed(1);
      lines.push([r.exec, r.assigned, r.contacted, r.pending, r.interested, r.followup, r.not_interested, r.unreachable, r.converted, `${pct}%`, `${share}%`].map(csvCell).join(","));
    });
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `santasa-telecaller-scorecard-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    notify("Downloaded Telecaller Scorecard CSV", "success");
  });

  bodyEl.querySelectorAll("[data-ma-chip]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextChip = btn.getAttribute("data-ma-chip") || "all";
      _metaState.chipFilter = nextChip;
      if (nextChip !== "all") _metaState.showReports = false;
      if (onRefresh) onRefresh(false);
      requestAnimationFrame(() => {
        document.getElementById("maLeadsAnchor")?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    });
  });

  const applyLiveSearch = (val) => {
    _metaState.search = val;
    const term = String(val || "").trim().toLowerCase();
    const clearBtn = bodyEl.querySelector("#maSearchClear");
    if (clearBtn) clearBtn.classList.toggle("hidden", !term);
    let visible = 0;
    bodyEl.querySelectorAll(".ma-lead-card").forEach((card) => {
      const hay = card.getAttribute("data-search-text") || "";
      const show = !term || hay.includes(term);
      card.style.display = show ? "" : "none";
      if (show) visible++;
    });
    const countEl = bodyEl.querySelector("#maVisibleCount");
    if (countEl) {
      countEl.textContent = `Showing ${visible} lead${visible === 1 ? "" : "s"}${term ? " (filtered)" : ""}`;
    }
  };

  bodyEl.querySelector("#maSearchInput")?.addEventListener("input", (e) => {
    applyLiveSearch(e.target.value);
  });

  bodyEl.querySelector("#maSearchInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.target.value = "";
      applyLiveSearch("");
    }
  });

  bodyEl.querySelector("#maSearchClear")?.addEventListener("click", () => {
    const inp = bodyEl.querySelector("#maSearchInput");
    if (inp) {
      inp.value = "";
      inp.focus();
    }
    applyLiveSearch("");
  });

  bodyEl.querySelector("#maToggleImportBtn")?.addEventListener("click", () => {
    _metaState.showImporter = !_metaState.showImporter;
    if (onRefresh) onRefresh(false);
    if (_metaState.showImporter) {
      requestAnimationFrame(() => {
        document.getElementById("maImportBox")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
    }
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
      const r = rows[i];
      if (statusEl) statusEl.textContent = `Importing ${i + 1}/${rows.length}...`;
      const { data, error } = await supabase.rpc("ingest_meta_lead", {
        ...r,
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

  bodyEl.querySelector("#maExportCsvBtn")?.addEventListener("click", () => {
    const callsMap = buildCallsMapByPhone(calls);
    const rows = (leads || []).filter(isSantasaLead).filter(isMetaLead)
      .filter((l) => _metaState.branchFilter === "ALL" || String(l.hospital_code || "").toUpperCase() === _metaState.branchFilter);
    const headers = [
      "Lead ID", "Date Received", "Patient Name", "Years of Marriage", "Phone Number",
      "City", "Age", "Treatment Interested", "Lead Status", "Consultation Date",
      "Follow-up Date", "Next Action", "Patient Responce", "Telecalling Name",
      "Coversion", "Branch", "Call Count", "Latest Recording URL",
    ];
    const lines = [headers.join(",")];
    rows.forEach((l) => {
      const lc = callsMap.get(`${String(l.hospital_code || "").toUpperCase()}::${core10(l.primary_phone || l.normalized_phone)}`) || [];
      const rec = lc.find((c) => Boolean(c.recording_url));
      lines.push([
        l.external_lead_id || "", l.created_at || "", l.patient_name || "", l.years_of_marriage || "",
        core10(l.primary_phone || l.normalized_phone), l.city || "", l.age || "", l.treatment || "",
        l.lead_status || "", l.consultation_date || "", l.next_followup_at || "", l.next_action || "",
        l.patient_response || "", l.assigned_to_email || l.telecalling_name || "",
        l.conversion_status || "", l.hospital_code || "", lc.length, rec?.recording_url || "",
      ].map(csvCell).join(","));
    });
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `santasa-meta-leads-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    notify(`Exported ${rows.length} Meta Ads leads`, "success");
  });

  bodyEl.querySelectorAll(".ma-act-wa").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (onWhatsApp) {
        onWhatsApp({
          phone: btn.getAttribute("data-phone"),
          patientName: btn.getAttribute("data-name"),
          hospitalCode: btn.getAttribute("data-hosp"),
        });
      }
    });
  });

  bodyEl.querySelectorAll(".ma-act-edit").forEach((btn) => {
    btn.addEventListener("click", () => {
      _metaState.editingLeadId = btn.getAttribute("data-id");
      if (onRefresh) onRefresh(false);
      requestAnimationFrame(() => {
        document.querySelector(".ma-drawer-card")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
    });
  });

  bodyEl.querySelector("#maEditClose")?.addEventListener("click", () => {
    _metaState.editingLeadId = null;
    if (onRefresh) onRefresh(false);
  });
  bodyEl.querySelector("#maEditCancel")?.addEventListener("click", () => {
    _metaState.editingLeadId = null;
    if (onRefresh) onRefresh(false);
  });

  bodyEl.querySelector("#maEditSave")?.addEventListener("click", async (e) => {
    const id = e.currentTarget.getAttribute("data-id");
    const ageVal = parseInt(bodyEl.querySelector("#maEdAge")?.value, 10);
    const consultVal = bodyEl.querySelector("#maEdConsult")?.value;
    const fupVal = bodyEl.querySelector("#maEdFollowup")?.value;
    const payload = {
      lead_status: bodyEl.querySelector("#maEdStatus")?.value?.trim() || "New",
      treatment: bodyEl.querySelector("#maEdTreat")?.value?.trim() || null,
      city: bodyEl.querySelector("#maEdCity")?.value?.trim() || null,
      age: Number.isFinite(ageVal) && ageVal > 0 ? ageVal : null,
      years_of_marriage: bodyEl.querySelector("#maEdMarried")?.value?.trim() || null,
      consultation_date: consultVal ? new Date(`${consultVal}T10:00:00`).toISOString() : null,
      next_followup_at: fupVal ? new Date(`${fupVal}T10:00:00`).toISOString() : null,
      next_action: bodyEl.querySelector("#maEdNextAct")?.value?.trim() || null,
      conversion_status: bodyEl.querySelector("#maEdConv")?.value?.trim() || null,
      patient_response: bodyEl.querySelector("#maEdResp")?.value?.trim() || null,
      updated_at: new Date().toISOString(),
    };
    const { error } = await supabase.from("leads").update(payload).eq("id", id);
    if (error) {
      notify(`Save failed: ${error.message}`, "error");
      return;
    }
    notify("Meta lead updated!", "success");
    _metaState.editingLeadId = null;
    if (onRefresh) onRefresh(true);
  });
}
