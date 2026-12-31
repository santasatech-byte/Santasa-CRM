// ============================================================================
// Santasa Fertility & IVF — Verified WhatsApp Templates & Send Tracking
// Single source of truth for SMH (Mysuru) & SHH (Hassan) WA messages.
// ============================================================================

const WA_STORAGE_KEY = "santasa_wa_counts_v1";
const WA_NOTE_REGEX = /\[WA Sent:\s*(\d+)\s*\|\s*Last:\s*([^|\]]+?)(?:\s*\|\s*([^\]]+?))?\]/i;

export const SANTASA_BRAND = {
  name: "Santasa Fertility & IVF",
  website: "https://www.santasafertility.com/",
  instagram: "https://www.instagram.com/santasafertility/",
  youtube: "https://www.youtube.com/@santasaivf",
  doctors: [
    {
      name: "Dr. Sowmya Dinesh H R",
      role: "Founder & Medical Director",
      experience: "25+ years experience",
      credentials: "MBBS, MS OBG, FRCOG London",
    },
    {
      name: "Dr. Yogitha Rao Mudradi",
      role: "Consultant Fertility Specialist & Clinical Embryologist",
      experience: "22+ years experience",
      credentials: "",
    },
  ],
  branches: {
    SMH: {
      code: "SMH",
      city: "Mysuru",
      name: "Santasa Fertility & IVF, Mysore",
      address:
        "963/1A, New Kanthraju Urs Road, Vedanta Hemmige Circle, Lakshmipuram, Mysuru 570004",
      helpline: "096200 99936",
    },
    SHH: {
      code: "SHH",
      city: "Hassan",
      name: "Santasa IVF Centre, Hassan",
      address:
        "1st Floor, Shri Venkatadri 3rd, Ayyappa Swamy Temple Rd, next to Reliance Mart, Krishnaraja Pura, Hassan 573201",
      helpline: "096200 99969",
    },
  },
};

function resolveBranch(lead) {
  const code = String(lead?.hospital_code || lead?.branch_code || "SMH")
    .trim()
    .toUpperCase();
  return code === "SHH" ? SANTASA_BRAND.branches.SHH : SANTASA_BRAND.branches.SMH;
}

function getPatientName(lead) {
  const raw = String(lead?.patient_name || "").trim();
  if (!raw) return "there";
  // Keep readable casing while avoiding placeholder junk
  return raw;
}

function formatDateLabel(followupDate) {
  const raw = String(followupDate || "").trim();
  if (!raw) return "";
  // If already looks human-readable (e.g. "12 Jan, 10:30 AM"), keep as-is
  if (!/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw;
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return raw;
  return dt.toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: raw.includes("T") || raw.includes(" ") ? "2-digit" : undefined,
    minute: raw.includes("T") || raw.includes(" ") ? "2-digit" : undefined,
    hour12: true,
  });
}

function formatNowLabel() {
  try {
    return new Date().toLocaleString("en-IN", {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });
  } catch {
    return new Date().toISOString().slice(0, 16).replace("T", " ");
  }
}

function cleanPhone10(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (digits.length < 10) return "";
  return digits.slice(-10);
}

function getLeadKey(lead) {
  if (lead?.id !== undefined && lead?.id !== null && String(lead.id).trim() !== "") {
    return `id:${String(lead.id).trim()}`;
  }
  const p10 = cleanPhone10(lead?.primary_phone || lead?.normalized_phone || lead?.phone);
  return p10 ? `ph:${p10}` : "";
}

function readLocalStore() {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(WA_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeLocalStore(store) {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(WA_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

/**
 * Build a warm, personalized WhatsApp message for any CRM section or Lead Drawer scenario.
 * @param {Object} params
 * @param {string} params.section - today | followup | taken_time | not_answering | busy | unreachable | converted | not_interested | appt_booked | confirmed
 * @param {Object} [params.lead] - Lead record from Supabase
 * @param {string} [params.followupDate] - Optional follow-up / appointment date string
 * @param {string} [params.customNote] - Optional custom note appended at the end
 * @returns {string}
 */
export function buildSectionWhatsAppMessage({ section, lead, followupDate, customNote } = {}) {
  const name = getPatientName(lead);
  const branch = resolveBranch(lead);
  const dateLabel = formatDateLabel(followupDate);
  const note = String(customNote || "").trim();

  let key = String(section || "today").trim().toLowerCase();
  if (key === "not_answered") key = "not_answering";
  if (key === "all") key = "today";

  let body = "";

  switch (key) {
    case "followup": {
      const whenText = dateLabel ? `on *${dateLabel}*` : "as scheduled";
      body = [
        `Namaskara ${name} ji,`,
        ``,
        `This is a warm reminder from *${branch.name}* regarding your upcoming appointment/follow-up ${whenText}.`,
        ``,
        `Could you please reply *YES* to confirm, or let us know if you would like to reschedule to a more convenient time?`,
        ``,
        `Address: ${branch.address}`,
        `Helpline: ${branch.helpline}`,
        ``,
        `We look forward to welcoming you and supporting you on your journey.`,
      ].join("\n");
      break;
    }

    case "taken_time": {
      body = [
        `Namaskara ${name} ji,`,
        ``,
        `Thank you for speaking with us at *${branch.name}*. We completely understand you wanted a little time to think things over and discuss with family.`,
        ``,
        `Whenever you feel ready, please let us know *what day and time works best* for a quick, no-pressure chat. We are here to answer any questions at your pace.`,
        ``,
        `Helpline: ${branch.helpline}`,
        `Warm regards,`,
        `${branch.name} Team`,
      ].join("\n");
      break;
    }

    case "not_answering": {
      body = [
        `Namaskara ${name} ji,`,
        ``,
        `We tried reaching you from *${branch.name}* regarding your enquiry, and missed connecting with you.`,
        ``,
        `Please reply here with a *convenient time to call you back*, or feel free to call our helpline directly anytime.`,
        ``,
        `Helpline: ${branch.helpline}`,
        `Address: ${branch.address}`,
        ``,
        `Warm regards,`,
        `${branch.name} Team`,
      ].join("\n");
      break;
    }

    case "busy": {
      body = [
        `Namaskara ${name} ji,`,
        ``,
        `Sorry we caught you at a busy moment! This is from *${branch.name}*.`,
        ``,
        `Please let us know *when it would be a good time to call you back* — morning, afternoon, or evening — and we will gladly reach out then.`,
        ``,
        `Helpline: ${branch.helpline}`,
        `Warm regards,`,
        `${branch.name} Team`,
      ].join("\n");
      break;
    }

    case "unreachable": {
      body = [
        `Namaskara ${name} ji,`,
        ``,
        `We tried calling you from *${branch.name}*, but your number was unreachable / switched off.`,
        ``,
        `Whenever you see this message, please *reply right here* or share an *alternate phone number* and a good time to reach you. We would be happy to assist you.`,
        ``,
        `Helpline: ${branch.helpline}`,
        `Warm regards,`,
        `${branch.name} Team`,
      ].join("\n");
      break;
    }

    case "converted": {
      body = [
        `Namaskara ${name} ji,`,
        ``,
        `Thank you for choosing *${branch.name}*! We are honored to walk alongside you on your fertility journey.`,
        ``,
        `Please bring along any previous medical reports, scans, or prescriptions for your visit so our specialists can guide you thoroughly.`,
        ``,
        `Address: ${branch.address}`,
        `Helpline: ${branch.helpline}`,
        ``,
        `If you need any assistance before your visit, just reply to this message. Wishing you hope and good health!`,
      ].join("\n");
      break;
    }

    case "not_interested": {
      body = [
        `Namaskara ${name} ji,`,
        ``,
        `Thank you for your time — we truly respect your decision and there is zero pressure from our side.`,
        ``,
        `We just wanted to gently share that if you ever feel like getting clarity, second-opinion guidance, or simply exploring what is possible, *just one consultation* can bring real peace of mind and renewed hope.`,
        ``,
        `At *${branch.name}*, you will be cared for by deeply experienced specialists:`,
        `• *Dr. Sowmya Dinesh H R* — Founder & Medical Director (25+ yrs experience, MBBS, MS OBG, FRCOG London)`,
        `• *Dr. Yogitha Rao Mudradi* — Consultant Fertility Specialist & Clinical Embryologist (22+ yrs experience)`,
        ``,
        `Whenever the time feels right for you, you can also explore our stories, guidance, and updates here:`,
        `Website: ${SANTASA_BRAND.website}`,
        `Instagram: ${SANTASA_BRAND.instagram}`,
        `YouTube: ${SANTASA_BRAND.youtube}`,
        ``,
        `Our doors are always open whenever you wish to talk. Wishing you and your family strength, warmth, and hope.`,
        ``,
        `Address: ${branch.address}`,
        `Helpline: ${branch.helpline}`,
      ].join("\n");
      break;
    }

    case "appt_booked": {
      const whenText = dateLabel ? `*${dateLabel}*` : "your scheduled date & time";
      body = [
        `Namaskara ${name} ji,`,
        ``,
        `Your consultation appointment at *${branch.name}* is booked for ${whenText}.`,
        ``,
        `Please bring any previous reports, scans, or prescriptions if available.`,
        ``,
        `Address: ${branch.address}`,
        `Helpline: ${branch.helpline}`,
        ``,
        `Reply here if you need directions or wish to reschedule. We look forward to seeing you!`,
      ].join("\n");
      break;
    }

    case "confirmed": {
      const whenText = dateLabel ? ` for *${dateLabel}*` : "";
      body = [
        `Namaskara ${name} ji,`,
        ``,
        `Thank you for confirming your visit to *${branch.name}*${whenText}.`,
        ``,
        `Please carry your previous reports/scans and arrive about 10 minutes early for smooth check-in.`,
        ``,
        `Address: ${branch.address}`,
        `Helpline: ${branch.helpline}`,
        ``,
        `Warm regards,`,
        `${branch.name} Team`,
      ].join("\n");
      break;
    }

    case "today":
    default: {
      body = [
        `Namaskara ${name} ji,`,
        ``,
        `Warm greetings from *${branch.name}*! Thank you for reaching out to us.`,
        ``,
        `Our fertility care team would love to understand your questions and guide you gently on the right next step. Please reply with a *convenient time to speak*, or call us directly anytime.`,
        ``,
        `Address: ${branch.address}`,
        `Helpline: ${branch.helpline}`,
        ``,
        `Warm regards,`,
        `${branch.name} Team`,
      ].join("\n");
      break;
    }
  }

  return note ? `${body}\n\nNote: ${note}` : body;
}

/**
 * Read WA send count and last sent label from lead.notes merged with localStorage.
 * Always takes the max count so the UI never drops.
 * @param {Object} lead
 * @returns {{ count: number, lastLabel: string, section: string }}
 */
export function getWaSendMeta(lead) {
  const notes = String(lead?.notes || "");
  const match = notes.match(WA_NOTE_REGEX);
  const noteCount = match ? Number.parseInt(match[1], 10) || 0 : 0;
  const noteLast = match ? String(match[2] || "").trim() : "";
  const noteSection = match ? String(match[3] || "").trim() : "";

  const key = getLeadKey(lead);
  const store = readLocalStore();
  const localEntry = key && store[key] && typeof store[key] === "object" ? store[key] : null;
  const localCount = localEntry ? Number.parseInt(localEntry.count, 10) || 0 : 0;
  const localLast = localEntry ? String(localEntry.lastLabel || "").trim() : "";
  const localSection = localEntry ? String(localEntry.section || "").trim() : "";

  if (localCount >= noteCount) {
    return {
      count: localCount,
      lastLabel: localLast || noteLast,
      section: localSection || noteSection,
    };
  }
  return {
    count: noteCount,
    lastLabel: noteLast || localLast,
    section: noteSection || localSection,
  };
}

/**
 * Increment WA send counter immediately in localStorage and persist the single
 * `[WA Sent: N | Last: ... | <section>]` marker in `public.leads.notes`.
 * Preserves all other note lines untouched.
 * @param {Object} supabase
 * @param {Object} lead
 * @param {string} section
 * @returns {Promise<{ count: number, lastLabel: string, section: string }>}
 */
export async function recordWaSend(supabase, lead, section) {
  const prev = getWaSendMeta(lead);
  const count = prev.count + 1;
  const lastLabel = formatNowLabel();
  const cleanSection = String(section || "today").trim().toLowerCase();

  // 1. Update localStorage immediately so UI updates never drop
  const key = getLeadKey(lead);
  if (key) {
    const store = readLocalStore();
    store[key] = { count, lastLabel, section: cleanSection };
    writeLocalStore(store);
  }

  // 2. Build updated notes preserving every other line
  const marker = `[WA Sent: ${count} | Last: ${lastLabel} | ${cleanSection}]`;
  const existingNotes = String(lead?.notes || "");
  let nextNotes = "";

  if (WA_NOTE_REGEX.test(existingNotes)) {
    nextNotes = existingNotes.replace(WA_NOTE_REGEX, marker);
  } else if (existingNotes.trim()) {
    nextNotes = `${existingNotes.trimEnd()}\n${marker}`;
  } else {
    nextNotes = marker;
  }

  if (lead && typeof lead === "object") {
    lead.notes = nextNotes;
  }

  // 3. Persist to Supabase public.leads safely
  if (supabase && lead?.id) {
    try {
      await supabase.from("leads").update({ notes: nextNotes }).eq("id", lead.id);
    } catch (err) {
      console.warn("Could not persist WA send count to Supabase:", err);
    }
  }

  return { count, lastLabel, section: cleanSection };
}

/**
 * Build a WhatsApp wa.me deep link for an Indian 10-digit mobile number.
 * @param {string} phone10
 * @param {string} message
 * @returns {string}
 */
export function buildWaUrl(phone10, message) {
  const p10 = cleanPhone10(phone10);
  if (!p10) return "";
  return `https://wa.me/91${p10}?text=${encodeURIComponent(String(message || ""))}`;
}
