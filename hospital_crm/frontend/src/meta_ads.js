// ============================================================================
// Santasa CRM — Meta Ads Lead Manager, Importer & Performance Scorecard
// Strictly scoped to Santasa branches (SMH & SHH). Never touches SSM or EDC.
// ============================================================================
import { supabase } from "./supabase.js";

const _metaState = {
  branchFilter: "ALL", // ALL | SMH | SHH
  chipFilter: "all", // all | uncalled | followup | booked | converted
  search: "",
  showImporter: false,
  editingLeadId: null,
};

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

export function renderMetaAdsPanel({ leads = [], calls = [], search = "", forcedBranch = null } = {}) {
  const lockedBranch = forcedBranch && (forcedBranch === "SHH" || forcedBranch === "SMH") ? forcedBranch : null;
  if (lockedBranch) _metaState.branchFilter = lockedBranch;
  const callsMap = buildCallsMapByPhone(calls);
  const metaLeads = (leads || [])
    .filter(isSantasaLead)
    .filter(isMetaLead)
    .filter((l) => (lockedBranch || _metaState.branchFilter) === "ALL" || String(l.hospital_code || "").toUpperCase() === (lockedBranch || _metaState.branchFilter));

  const q = String(search || _metaState.search || "").trim().toLowerCase();
  const searched = q
    ? metaLeads.filter((l) =>
        `${l.external_lead_id || ""} ${l.patient_name || ""} ${l.primary_phone || ""} ${l.city || ""} ${l.treatment || ""} ${l.lead_status || ""} ${l.assigned_to_email || ""} ${l.telecalling_name || ""} ${l.patient_response || ""}`
          .toLowerCase()
          .includes(q)
      )
    : metaLeads;

  const getCalls = (l) => callsMap.get(`${String(l.hospital_code || "").toUpperCase()}::${core10(l.primary_phone || l.normalized_phone)}`) || [];

  // Funnel & Scorecard Metrics
  const totalMeta = metaLeads.length;
  const calledCount = metaLeads.filter((l) => getCalls(l).length > 0).length;
  const connectedCount = metaLeads.filter((l) => getCalls(l).some((c) => Number(c.duration || 0) > 0)).length;
  const recordedCount = metaLeads.filter((l) => getCalls(l).some((c) => Boolean(c.recording_url))).length;
  const bookedCount = metaLeads.filter(isBookedLead).length;
  const convertedCount = metaLeads.filter(isConvertedLead).length;

  // Apply chip filter for list
  const displayed = searched.filter((l) => {
    const lCalls = getCalls(l);
    if (_metaState.chipFilter === "uncalled") return lCalls.length === 0 && !isConvertedLead(l);
    if (_metaState.chipFilter === "followup") return Boolean(l.next_followup_at) && !isConvertedLead(l);
    if (_metaState.chipFilter === "booked") return isBookedLead(l);
    if (_metaState.chipFilter === "converted") return isConvertedLead(l);
    return true;
  });

  // Breakdowns
  const countBy = (arr, fn) => {
    const m = new Map();
    arr.forEach((x) => {
      const k = fn(x) || "Unknown";
      m.set(k, (m.get(k) || 0) + 1);
    });
    return Array.from(m.entries()).sort((a, b) => b[1] - a[1]).slice(0, 6);
  };
  const topCities = countBy(metaLeads, (l) => l.city);
  const topTreatments = countBy(metaLeads, (l) => l.treatment);

  // Executive leaderboard
  const execMap = new Map();
  metaLeads.forEach((l) => {
    const exec = l.assigned_to_email || l.telecalling_name || "Unassigned";
    if (!execMap.has(exec)) {
      execMap.set(exec, { exec, assigned: 0, called: 0, recorded: 0, booked: 0, converted: 0 });
    }
    const row = execMap.get(exec);
    const lc = getCalls(l);
    row.assigned++;
    if (lc.length > 0) row.called++;
    if (lc.some((c) => Boolean(c.recording_url))) row.recorded++;
    if (isBookedLead(l)) row.booked++;
    if (isConvertedLead(l)) row.converted++;
  });
  const leaderboardRows = Array.from(execMap.values()).sort((a, b) => b.converted - a.converted || b.assigned - a.assigned);

  const editLead = _metaState.editingLeadId ? metaLeads.find((l) => l.id === _metaState.editingLeadId) : null;

  const cardsHtml = displayed.length
    ? displayed.slice(0, 100).map((l) => {
        const lc = getCalls(l);
        const recCall = lc.find((c) => Boolean(c.recording_url));
        const p10 = core10(l.primary_phone || l.normalized_phone);
        const hCode = String(l.hospital_code || "SMH").toUpperCase();
        const ageMins = l.created_at ? Math.max(0, Math.round((Date.now() - new Date(l.created_at).getTime()) / 60000)) : 0;
        const slaTag = lc.length === 0 && !isConvertedLead(l)
          ? ageMins > 15
            ? `<span class="pt-status-badge pt-status-noreply">🔥 Uncalled</span>`
            : `<span class="badge-pill in-progress">⏱ New (${ageMins}m)</span>`
          : `<span class="badge-pill completed">📞 ${lc.length} call${lc.length === 1 ? "" : "s"}</span>`;
        const convTag = isConvertedLead(l)
          ? `<span class="badge-pill converted">✅ ${esc(l.conversion_status || "Converted")}</span>`
          : "";

        return `
        <div class="content-card" style="padding:14px;margin-bottom:10px;border-left:4px solid ${hCode === "SMH" ? "#6366f1" : "#0d9488"};">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;flex-wrap:wrap;">
            <div>
              <span class="tenant-pill ${hCode === "SMH" ? "smh" : "shh"}">${hCode}</span>
              <strong style="font-size:15px;margin-left:4px;">${esc(l.patient_name || "Meta Lead")}</strong>
              ${l.external_lead_id ? `<span style="font-size:11px;color:#64748b;margin-left:6px;">#${esc(l.external_lead_id)}</span>` : ""}
              <div style="font-size:12px;color:#475569;margin-top:4px;">
                <span style="font-family:monospace;font-weight:700;">${esc(p10)}</span>
                ${l.city ? ` • ${esc(l.city)}` : ""}
                ${l.age ? ` • Age ${esc(l.age)}` : ""}
                ${l.years_of_marriage ? ` • Married ${esc(l.years_of_marriage)}` : ""}
              </div>
            </div>
            <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center;">
              ${slaTag}
              <span class="badge-pill in-progress">${esc(l.lead_status || "New")}</span>
              ${convTag}
            </div>
          </div>

          <div style="display:flex;flex-wrap:wrap;gap:12px;font-size:12px;color:#334155;margin-top:8px;">
            <span><strong>Treatment:</strong> ${esc(l.treatment || "—")}</span>
            <span><strong>Received:</strong> ${esc(formatShortDate(l.created_at))}</span>
            <span><strong>Follow-up:</strong> ${esc(formatShortDate(l.next_followup_at))}</span>
            <span><strong>Consult:</strong> ${esc(formatShortDate(l.consultation_date))}</span>
            <span><strong>Telecaller:</strong> ${esc(l.assigned_to_email || l.telecalling_name || "Unassigned")}</span>
          </div>

          ${(l.next_action || l.patient_response) ? `
          <div style="font-size:12px;background:#f8fafc;border-radius:8px;padding:6px 10px;margin-top:8px;color:#334155;">
            ${l.next_action ? `<strong>Next Action:</strong> ${esc(l.next_action)}` : ""}
            ${l.next_action && l.patient_response ? " • " : ""}
            ${l.patient_response ? `<strong>Response:</strong> ${esc(l.patient_response)}` : ""}
          </div>` : ""}

          ${recCall ? `
          <div style="margin-top:8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;background:#f0fdfa;padding:6px 10px;border-radius:8px;border:1px solid #99f6e4;">
            <span style="font-size:11.5px;font-weight:700;color:#0f766e;">🎙 Recording (${recCall.duration || 0}s):</span>
            <audio class="sar-audio-player" controls preload="none" src="${esc(recCall.recording_url)}" style="height:28px;max-width:240px;"></audio>
          </div>` : ""}

          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px;">
            <a class="sar-btn sar-btn-sm sar-btn-dial" href="tel:+91${esc(p10)}">📞 Call</a>
            <button class="sar-btn sar-btn-sm sar-btn-wa ma-act-wa" data-phone="${esc(p10)}" data-name="${esc(l.patient_name || "Patient")}" data-hosp="${hCode}">💬 WhatsApp</button>
            <button class="sar-btn sar-btn-sm sar-btn-primary ma-act-edit" data-id="${esc(l.id)}">✏ Quick Update</button>
          </div>
        </div>`;
      }).join("")
    : `<div class="content-card" style="text-align:center;color:#64748b;padding:2rem;">No Santasa Meta Ads leads match this filter yet. Click <strong>📥 Import Excel / CSV</strong> to upload leads.</div>`;

  const editModalHtml = editLead ? `
    <div class="content-card" style="border:2px solid #0891b2;margin-bottom:14px;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
        <h3 style="margin:0;font-size:15px;">✏ Update Meta Lead: ${esc(editLead.patient_name)} (${esc(core10(editLead.primary_phone))})</h3>
        <button id="maEditClose" class="sar-btn sar-btn-sm">✕ Close</button>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px;">
        <input id="maEdStatus" class="hummatic-input" placeholder="Lead Status" value="${esc(editLead.lead_status || "")}" />
        <input id="maEdTreat" class="hummatic-input" placeholder="Treatment Interested" value="${esc(editLead.treatment || "")}" />
        <input id="maEdCity" class="hummatic-input" placeholder="City" value="${esc(editLead.city || "")}" />
        <input id="maEdAge" type="number" class="hummatic-input" placeholder="Age" value="${esc(editLead.age || "")}" />
        <input id="maEdMarried" class="hummatic-input" placeholder="Years of Marriage" value="${esc(editLead.years_of_marriage || "")}" />
        <input id="maEdConsult" type="date" class="hummatic-input" title="Consultation Date" value="${editLead.consultation_date ? String(editLead.consultation_date).slice(0, 10) : ""}" />
        <input id="maEdFollowup" type="date" class="hummatic-input" title="Follow-up Date" value="${editLead.next_followup_at ? String(editLead.next_followup_at).slice(0, 10) : ""}" />
        <input id="maEdNextAct" class="hummatic-input" placeholder="Next Action" value="${esc(editLead.next_action || "")}" />
        <input id="maEdConv" class="hummatic-input" placeholder="Conversion (Yes/No/IVF)" value="${esc(editLead.conversion_status || "")}" />
      </div>
      <textarea id="maEdResp" class="hummatic-textarea" rows="2" placeholder="Patient Response / Notes" style="margin-top:8px;">${esc(editLead.patient_response || "")}</textarea>
      <div style="margin-top:10px;display:flex;gap:8px;">
        <button id="maEditSave" class="sar-btn sar-btn-primary" data-id="${esc(editLead.id)}">💾 Save Update</button>
        <button id="maEditCancel" class="sar-btn">Cancel</button>
      </div>
    </div>` : "";

  return `
    <div style="display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between;align-items:center;margin-bottom:12px;">
      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
        ${lockedBranch
          ? `<span class="tenant-pill ${lockedBranch === "SMH" ? "smh" : "shh"}" style="padding:6px 10px;">${lockedBranch === "SMH" ? "SMH — Mysore" : "SHH — Hassan"}</span>`
          : `<select id="maBranchFilter" class="hummatic-select" style="width:170px;">
              <option value="ALL" ${_metaState.branchFilter === "ALL" ? "selected" : ""}>All Santasa (SMH + SHH)</option>
              <option value="SMH" ${_metaState.branchFilter === "SMH" ? "selected" : ""}>SMH — Mysore</option>
              <option value="SHH" ${_metaState.branchFilter === "SHH" ? "selected" : ""}>SHH — Hassan</option>
            </select>`}
        <button class="sar-tab-btn ${_metaState.chipFilter === "all" ? "active" : ""}" data-ma-chip="all">All (${totalMeta})</button>
        <button class="sar-tab-btn ${_metaState.chipFilter === "uncalled" ? "active" : ""}" data-ma-chip="uncalled">🔥 Uncalled (${totalMeta - calledCount})</button>
        <button class="sar-tab-btn ${_metaState.chipFilter === "followup" ? "active" : ""}" data-ma-chip="followup">📅 Follow-up</button>
        <button class="sar-tab-btn ${_metaState.chipFilter === "booked" ? "active" : ""}" data-ma-chip="booked">Booked (${bookedCount})</button>
        <button class="sar-tab-btn ${_metaState.chipFilter === "converted" ? "active" : ""}" data-ma-chip="converted">Converted (${convertedCount})</button>
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <button id="maToggleImportBtn" class="sar-btn sar-btn-primary">📥 Import Excel / CSV</button>
        <button id="maExportCsvBtn" class="sar-btn">⬇ Export 15-Col CSV</button>
      </div>
    </div>

    <div id="maImportBox" class="content-card ${_metaState.showImporter ? "" : "hidden"}" style="margin-bottom:14px;border-left:4px solid #0891b2;">
      <h3 style="margin:0 0 6px;font-size:14px;">📥 Import Santasa Meta Ads Sheet (SMH / SHH Only — Zero Duplicates)</h3>
      <p style="font-size:12px;color:#64748b;margin:0 0 8px;">Upload a <code>.csv</code> file or copy-paste directly from Excel / Google Sheets (supports all 15 columns including <em>Patient Responce</em> &amp; <em>Coversion</em>).</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px;">
        <select id="maImportBranch" class="hummatic-select" style="width:220px;">
          <option value="AUTO">Auto-Route by City (SMH / SHH)</option>
          <option value="SMH">Force SMH — Mysore (round-robin)</option>
          <option value="SHH">Force SHH — Hassan</option>
        </select>
        <input type="file" id="maImportFile" accept=".csv,.tsv,.txt" style="font-size:12px;" />
      </div>
      <textarea id="maImportPaste" class="hummatic-textarea" rows="4" placeholder="Paste rows with headers from Excel / Google Sheets here..."></textarea>
      <div style="margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
        <button id="maRunImportBtn" class="sar-btn sar-btn-primary">🚀 Import Leads Now</button>
        <button id="maCloseImportBtn" class="sar-btn">Cancel</button>
        <span id="maImportStatus" style="font-size:12px;font-weight:600;color:#0f766e;"></span>
      </div>
    </div>

    <div class="sar-kpi-grid" style="margin-bottom:14px;">
      <div class="sar-kpi-card in"><div class="sar-kpi-label">Meta Leads</div><div class="sar-kpi-val">${totalMeta}</div><div class="sar-kpi-sub">SHH + SMH</div></div>
      <div class="sar-kpi-card out"><div class="sar-kpi-label">Called</div><div class="sar-kpi-val">${calledCount}</div><div class="sar-kpi-sub">${totalMeta ? Math.round((calledCount / totalMeta) * 100) : 0}% attempted</div></div>
      <div class="sar-kpi-card done"><div class="sar-kpi-label">Connected / Rec</div><div class="sar-kpi-val">${connectedCount} / ${recordedCount}</div><div class="sar-kpi-sub">With audio</div></div>
      <div class="sar-kpi-card fup"><div class="sar-kpi-label">Consult Booked</div><div class="sar-kpi-val">${bookedCount}</div><div class="sar-kpi-sub">Scheduled</div></div>
      <div class="sar-kpi-card miss"><div class="sar-kpi-label">Converted</div><div class="sar-kpi-val">${convertedCount}</div><div class="sar-kpi-sub">${totalMeta ? Math.round((convertedCount / totalMeta) * 100) : 0}% conversion</div></div>
    </div>

    ${editModalHtml}

    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px;margin-bottom:14px;">
      <div class="content-card" style="padding:12px;">
        <h3 style="margin:0 0 8px;font-size:13px;">🏆 Telecaller Scorecard</h3>
        ${leaderboardRows.length
          ? `<table class="hummatic-table" style="font-size:12px;"><thead><tr><th>Executive</th><th>Leads</th><th>Called</th><th>Rec</th><th>Conv</th></tr></thead><tbody>${leaderboardRows.map((r) => `<tr><td>${esc(r.exec)}</td><td>${r.assigned}</td><td>${r.called}</td><td>${r.recorded}</td><td><strong>${r.converted}</strong></td></tr>`).join("")}</tbody></table>`
          : `<div style="font-size:12px;color:#94a3b8;">No leads assigned yet.</div>`}
      </div>
      <div class="content-card" style="padding:12px;">
        <h3 style="margin:0 0 8px;font-size:13px;">📍 Top Cities &amp; Treatments</h3>
        <div style="font-size:12px;color:#334155;">
          <div style="margin-bottom:6px;"><strong>Cities:</strong> ${topCities.map(([k, v]) => `${esc(k)} (${v})`).join(", ") || "—"}</div>
          <div><strong>Treatments:</strong> ${topTreatments.map(([k, v]) => `${esc(k)} (${v})`).join(", ") || "—"}</div>
        </div>
      </div>
    </div>

    <div>${cardsHtml}</div>
  `;
}

export function bindMetaAdsEvents(bodyEl, { leads = [], calls = [], forcedBranch = null, onRefresh, onToast, onWhatsApp }) {
  const lockedBranch = forcedBranch && (forcedBranch === "SHH" || forcedBranch === "SMH") ? forcedBranch : null;
  const notify = (msg, type = "info") => (onToast ? onToast(msg, type) : console.log(msg));

  bodyEl.querySelector("#maBranchFilter")?.addEventListener("change", (e) => {
    _metaState.branchFilter = e.target.value || "ALL";
    if (onRefresh) onRefresh(false);
  });

  bodyEl.querySelectorAll("[data-ma-chip]").forEach((btn) => {
    btn.addEventListener("click", () => {
      _metaState.chipFilter = btn.getAttribute("data-ma-chip") || "all";
      if (onRefresh) onRefresh(false);
    });
  });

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
