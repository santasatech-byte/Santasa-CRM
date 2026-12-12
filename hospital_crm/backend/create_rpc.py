import psycopg2

conn = psycopg2.connect("postgresql://postgres.vdwpxcdpzhreonutitrc:cmW7zEtAJH5ziFyo@aws-0-ap-northeast-1.pooler.supabase.com:6543/postgres?sslmode=require")
cur = conn.cursor()

sql = """
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT oid::regprocedure AS sig
    FROM pg_proc
    WHERE proname = 'sync_mobile_call'
      AND pronamespace = 'public'::regnamespace
  LOOP
    EXECUTE 'DROP FUNCTION IF EXISTS ' || r.sig || ' CASCADE';
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.sync_mobile_call(
  p_phone text,
  p_hospital_code text DEFAULT 'SSM',
  p_direction text DEFAULT 'inbound',
  p_duration text DEFAULT '0',
  p_notes text DEFAULT '',
  p_call_id text DEFAULT NULL,
  p_status text DEFAULT NULL
) RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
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
    RETURN json_build_object(
      'success', false,
      'error', 'Invalid phone number: fewer than 10 digits',
      'phone', p_phone
    );
  END IF;

  v_core10 := right(v_clean, 10);
  v_norm := '+91' || v_core10;

  -- Safely parse p_duration (handles "15", 15, "", "[call_duration]", NULL)
  v_duration := COALESCE(NULLIF(regexp_replace(COALESCE(p_duration, '0'), '[^0-9]', '', 'g'), '')::int, 0);

  -- Map hospital code and id
  v_hosp_code := upper(COALESCE(NULLIF(trim(p_hospital_code), ''), 'SSM'));
  IF v_hosp_code = 'SHH' THEN
    v_hosp_id := 'hosp-shh-fd72cfcc';
  ELSIF v_hosp_code = 'SMH' THEN
    v_hosp_id := 'hosp-smh-42546563';
  ELSIF v_hosp_code = 'EDC' THEN
    v_hosp_id := 'hosp-edc-7a8b9c0d';
  ELSE
    v_hosp_code := 'SSM';
    v_hosp_id := 'hosp-ssm-c13526e4';
  END IF;

  v_direction := lower(COALESCE(NULLIF(trim(p_direction), ''), 'inbound'));

  -- Determine call status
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

  -- 1. Look up existing lead
  SELECT id, patient_name INTO v_lead_id, v_lead_name
  FROM public.leads
  WHERE hospital_code = v_hosp_code
    AND (primary_phone ILIKE '%' || v_core10 || '%' OR normalized_phone ILIKE '%' || v_core10 || '%')
  LIMIT 1;

  -- 2. Create new lead if not found, or bump updated_at on existing lead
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
    UPDATE public.leads
    SET updated_at = now(),
        last_contacted_at = now()
    WHERE id = v_lead_id;
  END IF;

  -- 3. Upsert Call record (supports 2-phase p_call_id update or 1-phase insert)
  IF p_call_id IS NOT NULL AND trim(p_call_id) <> '' THEN
    SELECT id, external_call_id, COALESCE(provider_metadata::jsonb, '{}'::jsonb)
    INTO v_call_id, v_ext_id, v_existing_meta
    FROM public.calls
    WHERE id = trim(p_call_id)
      AND hospital_id = v_hosp_id
    LIMIT 1;

    IF v_call_id IS NOT NULL THEN
      v_is_callback := COALESCE((v_existing_meta->>'is_callback')::boolean, false);
    END IF;
  END IF;

  IF v_call_id IS NULL THEN
    v_call_id := gen_random_uuid()::text;
    v_ext_id := 'mob-' || extract(epoch from now())::bigint || '-' || v_core10;
    v_existing_meta := '{}'::jsonb;
  END IF;

  -- 4. Callback tracking: when an outbound call connects/completes, resolve prior Missed calls
  IF v_direction LIKE '%out%' AND v_status <> 'Missed' THEN
    UPDATE public.calls
    SET status = 'Callback Done',
        provider_metadata = jsonb_set(
          COALESCE(provider_metadata::jsonb, '{}'::jsonb),
          '{callback_call_id}',
          to_jsonb(v_call_id)
        )::json,
        updated_at = now()
    WHERE hospital_id = v_hosp_id
      AND status = 'Missed'
      AND id <> v_call_id
      AND (phone_number ILIKE '%' || v_core10 || '%' OR normalized_phone ILIKE '%' || v_core10 || '%');

    GET DIAGNOSTICS v_callbacks_resolved = ROW_COUNT;
    IF v_callbacks_resolved > 0 THEN
      v_is_callback := true;
    END IF;

    IF v_is_callback AND v_status <> 'In Progress' THEN
      v_status := 'Callback';
    END IF;
  END IF;

  v_existing_meta := v_existing_meta || jsonb_build_object(
    'is_callback', v_is_callback,
    'callbacks_resolved', GREATEST(COALESCE((v_existing_meta->>'callbacks_resolved')::int, 0), v_callbacks_resolved),
    'notes', CASE WHEN COALESCE(trim(p_notes), '') <> '' THEN p_notes ELSE COALESCE(v_existing_meta->>'notes', '') END
  );

  -- Update existing call row if p_call_id matched, else insert new row
  IF p_call_id IS NOT NULL AND trim(p_call_id) <> '' AND v_call_id = trim(p_call_id) THEN
    UPDATE public.calls
    SET direction = v_direction,
        duration = COALESCE(v_duration, duration),
        status = v_status,
        recording_status = CASE
          WHEN recording_url IS NOT NULL THEN 'COMPLETED'
          ELSE v_recording_status
        END,
        provider_metadata = v_existing_meta::json,
        ended_at = CASE WHEN v_status <> 'In Progress' THEN now() ELSE ended_at END,
        updated_at = now()
    WHERE id = v_call_id;
  ELSE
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
  END IF;

  RETURN json_build_object(
    'success', true,
    'lead_id', v_lead_id,
    'patient_name', v_lead_name,
    'call_id', v_call_id,
    'external_call_id', v_ext_id,
    'status', v_status,
    'recording_status', v_recording_status,
    'is_callback', v_is_callback,
    'callbacks_resolved', v_callbacks_resolved,
    'hospital_code', v_hosp_code
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.sync_mobile_call(text, text, text, text, text, text, text) TO anon, authenticated, service_role;
"""

cur.execute(sql)
conn.commit()
print("Postgres sync_mobile_call RPC successfully updated!")
conn.close()
