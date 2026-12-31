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
  const greeting =
    name === "there"
      ? "ನಮಸ್ಕಾರ / Namaskara,"
      : `ನಮಸ್ಕಾರ ${name} ಅವರೇ / Namaskara ${name} ji,`;
  const branch = resolveBranch(lead);
  const dateLabel = formatDateLabel(followupDate);
  const note = String(customNote || "").trim();

  let key = String(section || "today").trim().toLowerCase();
  if (key === "not_answered") key = "not_answering";
  if (key === "all") key = "today";

  let body = "";

  switch (key) {
    case "followup": {
      const whenEn = dateLabel ? `on *${dateLabel}*` : "as scheduled";
      const whenKn = dateLabel ? `*${dateLabel}* ರಂದು` : "ನಿಗದಿತ ಸಮಯಕ್ಕೆ";
      body = [
        greeting,
        ``,
        `ನಿಮ್ಮ ಮುಂದಿನ appointment / follow-up (${whenKn}) ಕುರಿತು *${branch.name}* ಇಂದ ಇದು ಪ್ರೀತಿಯ ನೆನಪಿಸುವಿಕೆ.`,
        `This is a warm reminder from *${branch.name}* regarding your upcoming appointment/follow-up ${whenEn}.`,
        ``,
        `ದಯವಿಟ್ಟು *YES* ಎಂದು reply ಮಾಡಿ confirm ಮಾಡಿ, ಅಥವಾ ಬೇರೆ ಸಮಯಕ್ಕೆ reschedule ಮಾಡಬೇಕಾದರೆ ನಮಗೆ ತಿಳಿಸಿ.`,
        `Please reply *YES* to confirm, or let us know if you would like to reschedule to a more convenient time.`,
        ``,
        `Address: ${branch.address}`,
        `Helpline: ${branch.helpline}`,
        ``,
        `ನಿಮ್ಮನ್ನು ಸ್ವಾಗತಿಸಲು ಮತ್ತು ನಿಮ್ಮ ಈ ಪಯಣದಲ್ಲಿ ಸಹಕರಿಸಲು ನಾವು ಸದಾ ಇಲ್ಲಿದ್ದೇವೆ. 🙏`,
      ].join("\n");
      break;
    }

    case "taken_time": {
      body = [
        greeting,
        ``,
        `*${branch.name}* ಜೊತೆ ಮಾತನಾಡಿದ್ದಕ್ಕೆ ಧನ್ಯವಾದಗಳು. ಕುಟುಂಬದೊಂದಿಗೆ ಚರ್ಚಿಸಿ ಯೋಚಿಸಲು ಸ್ವಲ್ಪ ಸಮಯ ಬೇಕೆಂದು ನಮಗೆ ಸಂಪೂರ್ಣ ಅರ್ಥವಾಗುತ್ತದೆ.`,
        `Thank you for speaking with us. We completely understand you wanted time to think things over and discuss with your family.`,
        ``,
        `ಯಾವಾಗ ಸಿದ್ಧವಾದರೂ, *ಯಾವ ದಿನ ಮತ್ತು ಸಮಯ* ನಿಮಗೆ ಸೂಕ್ತ ಎಂದು ನಮಗೆ ತಿಳಿಸಿ — ಯಾವುದೇ ಒತ್ತಡವಿಲ್ಲ, ನಿಮ್ಮ ಎಲ್ಲಾ ಪ್ರಶ್ನೆಗಳಿಗೆ ಉತ್ತರಿಸಲು ನಾವು ಇಲ್ಲಿದ್ದೇವೆ.`,
        `Whenever you feel ready, please let us know *what day and time works best* for a quick, no-pressure chat.`,
        ``,
        `Helpline: ${branch.helpline}`,
        `Warm regards,`,
        `${branch.name} Team`,
      ].join("\n");
      break;
    }

    case "not_answering": {
      body = [
        greeting,
        ``,
        `*${branch.name}* ಇಂದ ನಿಮ್ಮ enquiry ಕುರಿತು ಕರೆ ಮಾಡಿದ್ದೆವು, ಆದರೆ ಮಾತನಾಡಲು ಸಾಧ್ಯವಾಗಲಿಲ್ಲ.`,
        `We tried reaching you from *${branch.name}* regarding your enquiry, and missed connecting with you.`,
        ``,
        `ದಯವಿಟ್ಟು *ಯಾವ ಸಮಯಕ್ಕೆ callback ಮಾಡಬಹುದು* ಎಂದು ಇಲ್ಲಿ reply ಮಾಡಿ, ಅಥವಾ ನೇರವಾಗಿ ನಮ್ಮ helpline ಗೆ ಕರೆ ಮಾಡಿ.`,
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
        greeting,
        ``,
        `ಕ್ಷಮಿಸಿ, ನೀವು busy ಇದ್ದ ಸಮಯದಲ್ಲಿ ಕರೆ ಮಾಡಿದೆವು! ಇದು *${branch.name}* ಇಂದ.`,
        `Sorry we caught you at a busy moment! This is from *${branch.name}*.`,
        ``,
        `ದಯವಿಟ್ಟು *ಬೆಳಿಗ್ಗೆ, ಮಧ್ಯಾಹ್ನ, ಅಥವಾ ಸಂಜೆ* — ಯಾವ ಸಮಯ ನಿಮಗೆ ಅನುಕೂಲ ಎಂದು ತಿಳಿಸಿ. ಆ ಸಮಯಕ್ಕೆ ನಾವೇ ಸಂತೋಷದಿಂದ ಕರೆ ಮಾಡುತ್ತೇವೆ.`,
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
        greeting,
        ``,
        `*${branch.name}* ಇಂದ ಕರೆ ಮಾಡಿದಾಗ ನಿಮ್ಮ number unreachable / switched off ಆಗಿತ್ತು.`,
        `We tried calling you from *${branch.name}*, but your number was unreachable / switched off.`,
        ``,
        `ಈ message ನೋಡಿದಾಗ, ದಯವಿಟ್ಟು *ಇಲ್ಲಿಯೇ reply ಮಾಡಿ* ಅಥವಾ *ಬೇರೆ phone number* ಮತ್ತು ಮಾತನಾಡಲು ಸೂಕ್ತ ಸಮಯವನ್ನು ತಿಳಿಸಿ.`,
        `Whenever you see this message, please *reply right here* or share an *alternate phone number* and a good time to reach you. We are happy to assist you.`,
        ``,
        `Helpline: ${branch.helpline}`,
        `Warm regards,`,
        `${branch.name} Team`,
      ].join("\n");
      break;
    }

    case "converted": {
      body = [
        greeting,
        ``,
        `*${branch.name}* ಅನ್ನು ಆಯ್ಕೆ ಮಾಡಿಕೊಂಡಿದ್ದಕ್ಕೆ ಹೃತ್ಪೂರ್ವಕ ಧನ್ಯವಾದಗಳು! ನಿಮ್ಮ fertility ಪಯಣದಲ್ಲಿ ನಿಮ್ಮೊಂದಿಗೆ ಇರುವುದಕ್ಕೆ ನಮಗೆ ತುಂಬಾ ಸಂತೋಷ.`,
        `Thank you for choosing *${branch.name}*! We are honored to walk alongside you on your fertility journey.`,
        ``,
        `ದಯವಿಟ್ಟು ನಿಮ್ಮ ಹಳೆಯ medical reports, scans, ಅಥವಾ prescriptions ಇದ್ದರೆ ಭೇಟಿಯ ಸಮಯದಲ್ಲಿ ತೆಗೆದುಕೊಂಡು ಬನ್ನಿ, ಇದರಿಂದ ನಮ್ಮ specialists ನಿಮಗೆ ಸರಿಯಾದ ಮಾರ್ಗದರ್ಶನ ನೀಡಬಹುದು.`,
        `Please bring along any previous medical reports, scans, or prescriptions for your visit so our specialists can guide you thoroughly.`,
        ``,
        `Address: ${branch.address}`,
        `Helpline: ${branch.helpline}`,
        ``,
        `ನಿಮ್ಮ ಭೇಟಿಗೂ ಮುನ್ನ ಯಾವುದೇ ಸಹಾಯ ಬೇಕಿದ್ದರೆ ಇಲ್ಲಿಯೇ reply ಮಾಡಿ. ನಿಮಗೆ ಒಳ್ಳೆಯ ಆರೋಗ್ಯ ಮತ್ತು ಭರವಸೆ ಹಾರೈಸುತ್ತೇವೆ! 🙏`,
      ].join("\n");
      break;
    }

    case "not_interested": {
      body = [
        greeting,
        ``,
        `ನಿಮ್ಮ ಸಮಯಕ್ಕೆ ಧನ್ಯವಾದಗಳು. ನಿಮ್ಮ ನಿರ್ಧಾರವನ್ನು ನಾವು ಸಂಪೂರ್ಣ ಗೌರವಿಸುತ್ತೇವೆ — ನಮ್ಮ ಕಡೆಯಿಂದ ಯಾವುದೇ ಒತ್ತಡವಿಲ್ಲ (zero pressure).`,
        `Thank you for your time — we truly respect your decision and there is zero pressure from our side.`,
        ``,
        `ಆದರೆ ಒಂದೇ ಒಂದು ಪ್ರೀತಿಯ ಮಾತು: ಮುಂದೆ ಯಾವಾಗಲಾದರೂ ಸ್ಪಷ್ಟತೆ, second opinion, ಅಥವಾ ನಿಮಗಿರುವ ಸಾಧ್ಯತೆಗಳ ಬಗ್ಗೆ ತಿಳಿದುಕೊಳ್ಳಲು ಮನಸ್ಸಾದರೆ, *ಕೇವಲ ಒಂದು consultation (just one consultation)* ನಿಮಗೆ ನಿಜವಾದ ನೆಮ್ಮದಿ ಮತ್ತು ಹೊಸ ಭರವಸೆಯನ್ನು ನೀಡಬಹುದು.`,
        `If you ever feel like getting clarity, a second opinion, or simply exploring what is possible, *just one consultation* can bring real peace of mind and renewed hope.`,
        ``,
        `*${branch.name}* ನಲ್ಲಿ 25+ ವರ್ಷಗಳ ಅನುಭವವುಳ್ಳ ತಜ್ಞ ವೈದ್ಯರಿಂದ ನಿಮಗೆ ವೈಯಕ್ತಿಕ ಆರೈಕೆ ದೊರೆಯುತ್ತದೆ:`,
        `• *Dr. Sowmya Dinesh H R* — Founder & Medical Director (25+ years experience, MBBS, MS OBG, FRCOG London)`,
        `• *Dr. Yogitha Rao Mudradi* — Consultant Fertility Specialist & Clinical Embryologist (22+ years experience)`,
        ``,
        `ನಿಮಗೆ ಸಮಯವಾದಾಗ ನಮ್ಮ ಮಾಹಿತಿ ಮತ್ತು ಯಶಸ್ವಿ ಕಥೆಗಳನ್ನು ಇಲ್ಲಿ ನೋಡಬಹುದು:`,
        `Website: ${SANTASA_BRAND.website}`,
        `Instagram: ${SANTASA_BRAND.instagram}`,
        `YouTube: ${SANTASA_BRAND.youtube}`,
        ``,
        `ನಮ್ಮ ಬಾಗಿಲುಗಳು ನಿಮಗಾಗಿ ಸದಾ ತೆರೆದಿರುತ್ತವೆ. ನಿಮಗೂ ನಿಮ್ಮ ಕುಟುಂಬಕ್ಕೂ ಶಕ್ತಿ, ನೆಮ್ಮದಿ ಮತ್ತು ಭರವಸೆ ಹಾರೈಸುತ್ತೇವೆ. 🙏`,
        ``,
        `Address: ${branch.address}`,
        `Helpline: ${branch.helpline}`,
      ].join("\n");
      break;
    }

    case "appt_booked": {
      const whenEn = dateLabel ? `*${dateLabel}*` : "your scheduled date & time";
      const whenKn = dateLabel ? `*${dateLabel}*` : "ನಿಗದಿತ ದಿನಾಂಕ ಮತ್ತು ಸಮಯ";
      body = [
        greeting,
        ``,
        `*${branch.name}* ನಲ್ಲಿ ನಿಮ್ಮ consultation appointment ${whenKn} ಕ್ಕೆ book ಆಗಿದೆ.`,
        `Your consultation appointment at *${branch.name}* is booked for ${whenEn}.`,
        ``,
        `ದಯವಿಟ್ಟು ಹಳೆಯ reports, scans, ಅಥವಾ prescriptions ಇದ್ದರೆ ತೆಗೆದುಕೊಂಡು ಬನ್ನಿ.`,
        `Please bring any previous reports, scans, or prescriptions if available.`,
        ``,
        `Address: ${branch.address}`,
        `Helpline: ${branch.helpline}`,
        ``,
        `ದಾರಿ (directions) ಬೇಕಿದ್ದರೆ ಅಥವಾ reschedule ಮಾಡಬೇಕಿದ್ದರೆ ಇಲ್ಲಿಯೇ reply ಮಾಡಿ. ನಿಮ್ಮನ್ನು ಭೇಟಿಯಾಗಲು ನಾವು ಎದುರು ನೋಡುತ್ತಿದ್ದೇವೆ!`,
      ].join("\n");
      break;
    }

    case "confirmed": {
      const whenEn = dateLabel ? ` for *${dateLabel}*` : "";
      const whenKn = dateLabel ? ` (*${dateLabel}*)` : "";
      body = [
        greeting,
        ``,
        `*${branch.name}* ಗೆ ನಿಮ್ಮ ಭೇಟಿಯನ್ನು${whenKn} confirm ಮಾಡಿದ್ದಕ್ಕೆ ಧನ್ಯವಾದಗಳು.`,
        `Thank you for confirming your visit to *${branch.name}*${whenEn}.`,
        ``,
        `ದಯವಿಟ್ಟು ನಿಮ್ಮ ಹಳೆಯ reports/scans ತೆಗೆದುಕೊಂಡು ಬನ್ನಿ ಮತ್ತು ಸುಲಭ check-in ಗಾಗಿ 10 ನಿಮಿಷ ಮುಂಚಿತವಾಗಿ ಬನ್ನಿ.`,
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
        greeting,
        ``,
        `*${branch.name}* ಇಂದ ಪ್ರೀತಿಯ ನಮಸ್ಕಾರ! ನಮ್ಮನ್ನು ಸಂಪರ್ಕಿಸಿದ್ದಕ್ಕೆ ಧನ್ಯವಾದಗಳು.`,
        `Warm greetings from *${branch.name}*! Thank you for reaching out to us.`,
        ``,
        `ನಮ್ಮ fertility care team ನಿಮ್ಮ ಪ್ರಶ್ನೆಗಳನ್ನು ಕೇಳಿ, ನಿಮಗೆ ಸರಿಯಾದ ಮುಂದಿನ ಹೆಜ್ಜೆಯ ಬಗ್ಗೆ ಪ್ರೀತಿಯಿಂದ ಮಾರ್ಗದರ್ಶನ ನೀಡಲು ಸಿದ್ಧವಾಗಿದೆ.`,
        `Our fertility care team would love to understand your questions and guide you gently on the right next step.`,
        ``,
        `ದಯವಿಟ್ಟು ಮಾತನಾಡಲು *ಅನುಕೂಲವಾದ ಸಮಯ*ವನ್ನು reply ಮಾಡಿ, ಅಥವಾ ನೇರವಾಗಿ ನಮ್ಮ helpline ಗೆ ಕರೆ ಮಾಡಿ.`,
        `Please reply with a *convenient time to speak*, or call us directly anytime.`,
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
