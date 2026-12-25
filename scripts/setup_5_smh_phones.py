import json
import os
import urllib.request
import psycopg2

DB_URL = "postgresql://postgres.vdwpxcdpzhreonutitrc:cmW7zEtAJH5ziFyo@aws-0-ap-northeast-1.pooler.supabase.com:6543/postgres?sslmode=require"
SUPABASE_URL = "https://vdwpxcdpzhreonutitrc.supabase.co"
SERVICE_ROLE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")

conn = psycopg2.connect(DB_URL)
conn.autocommit = True
cur = conn.cursor()

# 1. Extend sync_mobile_call with optional p_device_id and p_desk_label for zero-overlap multi-phone tracking
cur.execute("""
CREATE OR REPLACE FUNCTION public.sync_mobile_call(
    p_phone text,
    p_hospital_code text DEFAULT 'SSM'::text,
    p_direction text DEFAULT 'inbound'::text,
    p_duration text DEFAULT '0'::text,
    p_notes text DEFAULT ''::text,
    p_call_id text DEFAULT NULL::text,
    p_status text DEFAULT NULL::text,
    p_device_id text DEFAULT NULL::text,
    p_desk_label text DEFAULT NULL::text
)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_clean text;
  v_core10 text;
  v_norm text;
  v_hosp_code text;
  v_hosp_id text;
  v_direction text;
  v_duration int;
  v_status text;
  v_recording_status text;
  v_lead_id text;
  v_lead_name text;
  v_lead_source text;
  v_call_id text;
  v_ext_id text;
  v_existing_meta jsonb;
  v_is_callback boolean := false;
  v_callbacks_resolved int := 0;
BEGIN
  v_clean := regexp_replace(COALESCE(p_phone, ''), '[^0-9]', '', 'g');
  IF length(v_clean) < 10 THEN
    RETURN json_build_object('success', false, 'error', 'Invalid phone number: fewer than 10 digits', 'phone', p_phone);
  END IF;

  v_core10 := right(v_clean, 10);
  v_norm := '+91' || v_core10;
  v_duration := COALESCE(NULLIF(regexp_replace(COALESCE(p_duration, '0'), '[^0-9]', '', 'g'), '')::int, 0);

  v_hosp_code := upper(COALESCE(NULLIF(trim(p_hospital_code), ''), 'SSM'));
  v_hosp_id := CASE v_hosp_code
    WHEN 'SHH' THEN 'hosp-shh-fd72cfcc'
    WHEN 'SMH' THEN 'hosp-smh-42546563'
    WHEN 'EDC' THEN 'hosp-edc-7a8b9c0d'
    ELSE 'hosp-ssm-c13526e4'
  END;

  v_direction := lower(COALESCE(NULLIF(trim(p_direction), ''), 'inbound'));

  IF p_status IS NOT NULL AND lower(trim(p_status)) = 'in progress' THEN
    v_status := 'In Progress';
  ELSIF v_duration = 0 OR v_direction LIKE '%miss%' OR lower(COALESCE(trim(p_status), '')) = 'missed' THEN
    v_status := 'Missed';
  ELSIF p_status IS NOT NULL AND trim(p_status) <> '' THEN
    v_status := trim(p_status);
  ELSE
    v_status := 'Completed';
  END IF;

  v_recording_status := CASE WHEN v_status = 'Missed' THEN 'NONE' ELSE 'PENDING' END;

  SELECT id, patient_name INTO v_lead_id, v_lead_name
  FROM public.leads
  WHERE hospital_code = v_hosp_code
    AND (primary_phone ILIKE '%' || v_core10 || '%' OR normalized_phone ILIKE '%' || v_core10 || '%')
  LIMIT 1;

  IF v_lead_id IS NULL THEN
    v_lead_id := gen_random_uuid()::text;
    IF v_status = 'Missed' THEN
      v_lead_source := 'Mobile Missed Call';
      v_lead_name := 'Missed Call (' || v_core10 || ')';
    ELSIF v_direction LIKE '%out%' THEN
      v_lead_source := 'Mobile Outbound Call';
      v_lead_name := 'Outbound Patient (' || v_core10 || ')';
    ELSE
      v_lead_source := 'Mobile Inbound Call';
      v_lead_name := 'Inbound Patient (' || v_core10 || ')';
    END IF;

    INSERT INTO public.leads (
      id, patient_name, primary_phone, normalized_phone, hospital_code, hospital_id,
      lead_status, lead_source, treatment, notes, is_archived, created_at, updated_at
    ) VALUES (
      v_lead_id, v_lead_name, v_core10, v_norm, v_hosp_code, v_hosp_id,
      'New', v_lead_source, 'IVF Consultation', COALESCE(p_notes, ''), false, now(), now()
    );
  ELSE
    UPDATE public.leads SET updated_at = now(), last_contacted_at = now() WHERE id = v_lead_id;
  END IF;

  v_call_id := gen_random_uuid()::text;
  v_ext_id := 'mob-' || extract(epoch from now())::bigint || '-' || v_core10;
  v_existing_meta := jsonb_strip_nulls(jsonb_build_object(
    'is_callback', v_is_callback,
    'callbacks_resolved', v_callbacks_resolved,
    'notes', NULLIF(trim(COALESCE(p_notes, '')), ''),
    'device_id', NULLIF(trim(COALESCE(p_device_id, '')), ''),
    'desk_label', NULLIF(trim(COALESCE(p_desk_label, '')), '')
  ));

  INSERT INTO public.calls (
    id, external_call_id, hospital_id, lead_id, phone_number, normalized_phone,
    direction, started_at, ended_at, duration, status, recording_status, provider,
    provider_metadata, created_at, updated_at
  ) VALUES (
    v_call_id, v_ext_id, v_hosp_id, v_lead_id, v_core10, v_norm,
    v_direction, now(), CASE WHEN v_status <> 'In Progress' THEN now() ELSE NULL END,
    COALESCE(v_duration, 0), v_status, v_recording_status, 'mobile-sync',
    v_existing_meta::json, now(), now()
  );

  RETURN json_build_object(
    'success', true,
    'lead_id', v_lead_id,
    'patient_name', v_lead_name,
    'call_id', v_call_id,
    'external_call_id', v_ext_id,
    'status', v_status,
    'recording_status', v_recording_status,
    'hospital_code', v_hosp_code
  );
END;
$function$;
""")
print("Updated sync_mobile_call with p_device_id + p_desk_label.")

# 2. Create 5 Santasa Mysore (SMH) phone accounts if SUPABASE_SERVICE_ROLE_KEY is provided
phones = [
    ("smh.phone1@santasa.com", "Santasa@SMH1!", "Santasa Mysore Phone 1"),
    ("smh.phone2@santasa.com", "Santasa@SMH2!", "Santasa Mysore Phone 2"),
    ("smh.phone3@santasa.com", "Santasa@SMH3!", "Santasa Mysore Phone 3"),
    ("smh.phone4@santasa.com", "Santasa@SMH4!", "Santasa Mysore Phone 4"),
    ("smh.phone5@santasa.com", "Santasa@SMH5!", "Santasa Mysore Phone 5"),
]

if SERVICE_ROLE_KEY:
    for email, pwd, name in phones:
        req = urllib.request.Request(
            f"{SUPABASE_URL}/auth/v1/admin/users",
            data=json.dumps({
                "email": email,
                "password": pwd,
                "email_confirm": True,
                "user_metadata": {"full_name": name, "hospital_code": "SMH", "role": "EXECUTIVE"},
            }).encode("utf-8"),
            headers={
                "apikey": SERVICE_ROLE_KEY,
                "Authorization": f"Bearer {SERVICE_ROLE_KEY}",
                "Content-Type": "application/json",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req) as resp:
                uid = json.loads(resp.read().decode("utf-8"))["id"]
                cur.execute(
                    """
                    INSERT INTO public.profiles (id, email, full_name, role, hospital_id, hospital_code, hospital_name, is_active)
                    VALUES (%s, %s, %s, 'EXECUTIVE', 'hosp-smh-42546563', 'SMH', 'Santasa Fertility & IVF, Mysore', true)
                    ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name, hospital_code = 'SMH', role = 'EXECUTIVE', is_active = true
                    """,
                    (uid, email, name),
                )
                print(f"Created {email} / {pwd} ({name})")
        except Exception as e:
            print(f"Skipped/error {email}: {e}")
else:
    print("Set SUPABASE_SERVICE_ROLE_KEY env var to auto-create the 5 SMH Auth users.")

conn.close()
