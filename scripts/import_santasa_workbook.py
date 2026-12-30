"""Idempotent importer for Santasa Fertility Meta Ads workbook into Supabase.
Reads CRM + QUESTIONS sheets strictly under SMH (Mysore) and SHH (Hassan).
Never touches SSM or EDC rows.
"""
import datetime as dt
import re
import uuid
from collections import Counter
import openpyxl
import psycopg2
from psycopg2.extras import execute_values

XLSX_PATH = r"C:\Users\Praveen\Downloads\Santasa lead Sheet.xlsx"
DB_URL = "postgresql://postgres.vdwpxcdpzhreonutitrc:cmW7zEtAJH5ziFyo@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres?sslmode=require"

HOSP_IDS = {
    "SMH": "hosp-smh-42546563",
    "SHH": "hosp-shh-fd72cfcc",
}

HASSAN_RE = re.compile(
    r"\b(hassan|hasaan|hasan|hsn|arasikere|arsikere|sakleshpur|sakaleshpur|"
    r"holenarasipur|holenarsipura|channarayapatna|channarayapattana|alur|belur|arkalgud|arakalgud)\b",
    re.I,
)

QUESTION_LABELS = [
    "Age (Self/Spouse)",
    "Years Married",
    "Trying for Baby (Yrs)",
    "Previous Doctors",
    "Tests Done",
    "Previous IUI/IVF",
    "Diagnosed Issues",
]

RECOVERABLE_BUCKETS = {"Interested", "Taken Time", "Busy", "Not Answering"}


def clean_text(val):
    if val is None:
        return None
    s = str(val).strip()
    if not s or s.lower() in {"nan", "none", "null", "`"}:
        return None
    return re.sub(r"\s+", " ", s)


def parse_phones(raw):
    if raw is None:
        return None, None
    s = str(raw)
    if isinstance(raw, float) and raw.is_integer():
        s = str(int(raw))
    s = s.replace("p:", "").replace("P:", "")
    # Split potential dual numbers on / , ; or newlines
    parts = re.split(r"[/,;\n|]+", s)
    found = []
    for p in parts:
        digits = re.sub(r"\D", "", p)
        if len(digits) == 12 and digits.startswith("91"):
            digits = digits[2:]
        elif len(digits) == 11 and digits.startswith("0"):
            digits = digits[1:]
        if len(digits) >= 10:
            c10 = digits[-10:]
            if c10 not in found and c10[0] in "6789":
                found.append(c10)
    if not found:
        # fallback: find any 10-digit run starting 6-9
        for m in re.findall(r"(?<!\d)([6-9]\d{9})(?!\d)", re.sub(r"[\s\-]", "", s)):
            if m not in found:
                found.append(m)
    if not found:
        return None, None
    return found[0], (found[1] if len(found) > 1 else None)


def parse_date(val):
    if val is None:
        return None
    if isinstance(val, dt.datetime):
        return val.replace(tzinfo=dt.timezone.utc)
    if isinstance(val, dt.date):
        return dt.datetime(val.year, val.month, val.day, 10, 0, tzinfo=dt.timezone.utc)
    s = str(val).strip()
    if not s:
        return None
    for fmt in ("%d-%m-%Y", "%d/%m/%Y", "%Y-%m-%d", "%d-%m-%y", "%d/%m/%y"):
        try:
            d = dt.datetime.strptime(s[:10], fmt)
            return d.replace(hour=10, tzinfo=dt.timezone.utc)
        except ValueError:
            pass
    m = re.match(r"^(\d{1,2})[./-](\d{1,2})[./-](\d{4})", s)
    if m:
        dd, mm, yyyy = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if 1 <= mm <= 12 and 1 <= dd <= 31:
            try:
                return dt.datetime(yyyy, mm, dd, 10, 0, tzinfo=dt.timezone.utc)
            except ValueError:
                return None
    return None


def parse_age(val):
    if val is None:
        return None
    m = re.search(r"\b(\d{2})\b", str(val))
    if m:
        n = int(m.group(1))
        if 16 <= n <= 75:
            return n
    return None


def normalize_telecaller(raw):
    s = clean_text(raw)
    if not s:
        return "Unassigned"
    low = s.lower()
    if "/" in low or "," in low or "&" in low or " and " in low:
        return "Shared / Team"
    if "ashw" in low or "aswh" in low:
        return "Ashwini"
    if any(k in low for k in ("sneha", "snha", "sbeha", "sneah")):
        return "Sneha"
    if any(k in low for k in ("sindhu", "sinhu", "sidhu")):
        return "Sindhu"
    if "ranj" in low:
        return "Ranjitha"
    return s.title()


def extract_conversion_by(conv_text):
    if not conv_text:
        return None
    low = conv_text.lower()
    if "done by" in low or "converted by" in low:
        if "ashw" in low:
            return "Ashwini"
        if any(k in low for k in ("sneha", "snha", "sbeha", "sneah")):
            return "Sneha"
        if "sindhu" in low or "sinhu" in low:
            return "Sindhu"
        if "ranj" in low:
            return "Ranjitha"
    return None


def normalize_status(raw_status, raw_conv):
    st = (clean_text(raw_status) or "").lower()
    cv = (clean_text(raw_conv) or "").lower()
    if (
        "convert" in st
        or "ongoing" in st
        or ("done by" in cv)
        or (cv in {"yes", "converted", "started", "done"})
        or ("convers" in cv and "by" in cv)
    ):
        return "Converted"
    if "not int" in st or "not inter" in st or "no int" in st:
        return "Not Interested"
    if "intrest" in st or "interest" in st:
        return "Interested"
    if "taken" in st or "time" in st:
        return "Taken Time"
    if "busy" in st or "later" in st or "call back" in st or "callback" in st:
        return "Busy"
    if any(k in st for k in ("not ans", "not rec", "no ans", "ringing", "unans", "not conn")):
        return "Not Answering"
    if any(
        k in st
        for k in (
            "switch", "swiff", "swich", "out of", "serive", "service",
            "no incoming", "wrong", "invaild", "invalid", "not reach", "unreachable",
        )
    ):
        return "Unreachable"
    if not st:
        return "Pending"
    return clean_text(raw_status) or "Pending"


def route_branch(city, response, next_action, treatment):
    text_priority = " ".join(filter(None, [response, next_action, treatment]))
    if re.search(r"\b(hassan|hasaan|hasan|hsn)\b", text_priority, re.I):
        return "SHH"
    if re.search(r"\b(mysore|mysuru|mys)\b", text_priority, re.I):
        return "SMH"
    if city and HASSAN_RE.search(city):
        return "SHH"
    return "SMH"


def main():
    wb = openpyxl.load_workbook(XLSX_PATH, read_only=True, data_only=True)

    # 1. Load QUESTIONS sheet by Lead ID
    questions_map = {}
    if "QUESTIONS" in wb.sheetnames:
        ws_q = wb["QUESTIONS"]
        for i, row in enumerate(ws_q.iter_rows(values_only=True)):
            if i < 2 or not row:
                continue
            lid = clean_text(row[0])
            if not lid:
                continue
            parts = []
            for j, label in enumerate(QUESTION_LABELS, start=1):
                if j < len(row):
                    ans = clean_text(row[j])
                    if ans:
                        parts.append(f"{label}: {ans}")
            if parts:
                questions_map[lid.upper()] = " | ".join(parts)

    # 2. Load CRM sheet
    ws = wb["CRM"]
    records = []
    skipped = Counter()
    now = dt.datetime.now(dt.timezone.utc)

    for i, row in enumerate(ws.iter_rows(values_only=True)):
        if i < 2 or not row:
            continue
        ext_id = clean_text(row[0])
        if not ext_id or not re.match(r"^SF-\d+", ext_id, re.I):
            skipped["non_sf_row"] += 1
            continue
        # Skip banner/offer divider rows where phone is missing
        p1, p2 = parse_phones(row[4] if len(row) > 4 else None)
        if not p1:
            skipped["invalid_or_blank_phone"] += 1
            continue

        date_recv = parse_date(row[1] if len(row) > 1 else None) or now
        # Clamp accidental future/typo years > 2027 back to 2026
        if date_recv.year > 2027 or date_recv.year < 2024:
            date_recv = date_recv.replace(year=2026)

        patient_name = clean_text(row[2] if len(row) > 2 else None) or f"Meta Lead ({p1})"
        years_married = clean_text(row[3] if len(row) > 3 else None)
        city = clean_text(row[5] if len(row) > 5 else None) or "Mysore"
        age = parse_age(row[6] if len(row) > 6 else None)
        treatment = clean_text(row[7] if len(row) > 7 else None)
        raw_status = row[8] if len(row) > 8 else None
        consult_date = parse_date(row[9] if len(row) > 9 else None)
        followup_date = parse_date(row[10] if len(row) > 10 else None)
        next_action = clean_text(row[11] if len(row) > 11 else None)
        patient_resp = clean_text(row[12] if len(row) > 12 else None)
        tele_raw = row[13] if len(row) > 13 else None
        conv_raw = clean_text(row[14] if len(row) > 14 else None)

        lead_status = normalize_status(raw_status, conv_raw)
        telecaller = normalize_telecaller(tele_raw)
        conv_by = extract_conversion_by(conv_raw)
        if lead_status == "Converted" and not conv_raw:
            conv_val = f"Converted ({telecaller})" if telecaller != "Unassigned" else "Converted"
        elif conv_raw:
            conv_val = conv_raw
        else:
            conv_val = None

        hosp_code = route_branch(city, patient_resp, next_action, treatment)
        intake_q = questions_map.get(ext_id.upper())
        notes_parts = []
        if raw_status and str(raw_status).strip() and str(raw_status).strip().lower() != lead_status.lower():
            notes_parts.append(f"Sheet Status: {clean_text(raw_status)}")
        if conv_by:
            notes_parts.append(f"Conversion By: {conv_by}")
        if intake_q:
            notes_parts.append(f"[Intake] {intake_q}")
        notes = "\n".join(notes_parts) if notes_parts else None

        records.append({
            "ext_id": ext_id.upper(),
            "hosp_code": hosp_code,
            "hosp_id": HOSP_IDS[hosp_code],
            "patient_name": patient_name[:200],
            "primary_phone": p1,
            "secondary_phone": p2,
            "years_married": years_married,
            "city": city[:100],
            "age": age,
            "treatment": treatment,
            "lead_status": lead_status[:80],
            "consult_date": consult_date,
            "followup_date": followup_date,
            "next_action": next_action,
            "patient_response": patient_resp,
            "telecalling_name": telecaller,
            "conversion_status": conv_val,
            "notes": notes,
            "created_at": date_recv,
        })

    wb.close()

    # Deduplicate by (hosp_code, ext_id) keeping latest occurrence
    dedup = {}
    for r in records:
        dedup[(r["hosp_code"], r["ext_id"])] = r
    final_rows = list(dedup.values())

    print(f"Parsed {len(final_rows)} unique SF leads from workbook. Skipped: {dict(skipped)}")
    print(f"Intake Q matched: {sum(1 for r in final_rows if r['notes'] and '[Intake]' in r['notes'])}")
    print("Branch split:", Counter(r["hosp_code"] for r in final_rows))
    print("Status split:", Counter(r["lead_status"] for r in final_rows).most_common())
    print("Month split:", sorted(Counter(r["created_at"].strftime("%Y-%m") for r in final_rows).items()))
    print("Telecaller split:", Counter(r["telecalling_name"] for r in final_rows).most_common())

    conn = psycopg2.connect(DB_URL)
    conn.autocommit = False
    cur = conn.cursor()
    cur.execute("SET default_transaction_read_only = off;")

    # Upsert leads in batch
    lead_values = [
        (
            f"meta-{r['hosp_code'].lower()}-{r['ext_id'].lower()}",
            r["patient_name"],
            r["primary_phone"],
            r["primary_phone"],
            r["secondary_phone"],
            r["age"],
            r["city"],
            r["city"],
            "Meta Ads",
            "Fertility & IVF",
            r["treatment"],
            r["lead_status"],
            "HIGH" if r["lead_status"] in {"Interested", "Taken Time"} else "MEDIUM",
            r["followup_date"],
            r["notes"],
            False,
            r["created_at"],
            now,
            r["treatment"],
            r["consult_date"],
            r["hosp_id"],
            r["hosp_code"],
            r["ext_id"],
            r["years_married"],
            r["next_action"],
            r["patient_response"],
            r["conversion_status"],
            r["telecalling_name"],
            "Digital Patient",
        )
        for r in final_rows
    ]

    execute_values(
        cur,
        """
        INSERT INTO public.leads (
            id, patient_name, primary_phone, normalized_phone, secondary_phone,
            age, location, city, lead_source, department, service_interested,
            lead_status, priority, next_followup_at, notes, is_archived,
            created_at, updated_at, treatment, consultation_date,
            hospital_id, hospital_code, external_lead_id, years_of_marriage,
            next_action, patient_response, conversion_status, telecalling_name,
            patient_type
        ) VALUES %s
        ON CONFLICT (id)
        DO UPDATE SET
            patient_name = EXCLUDED.patient_name,
            primary_phone = EXCLUDED.primary_phone,
            normalized_phone = EXCLUDED.normalized_phone,
            secondary_phone = COALESCE(EXCLUDED.secondary_phone, public.leads.secondary_phone),
            age = COALESCE(EXCLUDED.age, public.leads.age),
            city = EXCLUDED.city,
            location = EXCLUDED.location,
            lead_status = EXCLUDED.lead_status,
            priority = EXCLUDED.priority,
            next_followup_at = COALESCE(EXCLUDED.next_followup_at, public.leads.next_followup_at),
            notes = COALESCE(EXCLUDED.notes, public.leads.notes),
            treatment = COALESCE(EXCLUDED.treatment, public.leads.treatment),
            consultation_date = COALESCE(EXCLUDED.consultation_date, public.leads.consultation_date),
            years_of_marriage = COALESCE(EXCLUDED.years_of_marriage, public.leads.years_of_marriage),
            next_action = COALESCE(EXCLUDED.next_action, public.leads.next_action),
            patient_response = COALESCE(EXCLUDED.patient_response, public.leads.patient_response),
            conversion_status = COALESCE(EXCLUDED.conversion_status, public.leads.conversion_status),
            telecalling_name = EXCLUDED.telecalling_name,
            updated_at = EXCLUDED.updated_at
        """,
        lead_values,
        page_size=250,
    )

    # Fetch existing pending followup reminders for SMH/SHH to avoid duplicates
    cur.execute(
        r"""SELECT hospital_code, right(regexp_replace(coalesce(phone_number,''), '\D', '', 'g'), 10)
           FROM public.reminders
           WHERE hospital_code IN ('SMH', 'SHH') AND reminder_type = 'followup' AND status = 'pending'"""
    )
    existing_rem = set((h, p) for h, p in cur.fetchall() if p)

    rem_values = []
    for r in final_rows:
        if r["lead_status"] not in RECOVERABLE_BUCKETS:
            continue
        key = (r["hosp_code"], r["primary_phone"])
        if key in existing_rem:
            continue
        existing_rem.add(key)
        due = r["followup_date"] or (now + dt.timedelta(hours=2))
        rem_note = f"[{r['lead_status']}] {r['ext_id']}"
        if r["telecalling_name"] and r["telecalling_name"] != "Unassigned":
            rem_note += f" • Telecaller: {r['telecalling_name']}"
        if r["next_action"]:
            rem_note += f" • Next: {r['next_action']}"
        elif r["patient_response"]:
            rem_note += f" • {r['patient_response'][:120]}"
        rem_values.append((
            f"rem-meta-{r['hosp_code'].lower()}-{r['ext_id'].lower()}",
            r["hosp_id"],
            r["hosp_code"],
            f"meta-{r['hosp_code'].lower()}-{r['ext_id'].lower()}",
            None,
            r["primary_phone"],
            r["patient_name"],
            "followup",
            "pending",
            due,
            rem_note[:500],
            now,
            now,
            None,
        ))

    if rem_values:
        execute_values(
            cur,
            """
            INSERT INTO public.reminders (
                id, hospital_id, hospital_code, lead_id, call_id, phone_number,
                patient_name, reminder_type, status, due_at, notes, created_at,
                updated_at, completed_at
            ) VALUES %s
            ON CONFLICT (id) DO NOTHING
            """,
            rem_values,
            page_size=250,
        )

    conn.commit()
    print(f"\nDB COMMITTED: {len(lead_values)} leads upserted, {len(rem_values)} followup reminders queued.")

    cur.execute(
        "SELECT hospital_code, count(*), count(*) FILTER (WHERE external_lead_id IS NOT NULL) FROM public.leads GROUP BY 1 ORDER BY 1"
    )
    print("VERIFIED LEADS:", cur.fetchall())
    cur.execute(
        "SELECT hospital_code, reminder_type, status, count(*) FROM public.reminders WHERE hospital_code IN ('SMH','SHH') GROUP BY 1,2,3 ORDER BY 1,2,3"
    )
    print("VERIFIED REMINDERS (SMH/SHH):", cur.fetchall())
    conn.close()


if __name__ == "__main__":
    main()
