import psycopg2

DB_URL = "postgresql://postgres.vdwpxcdpzhreonutitrc:cmW7zEtAJH5ziFyo@aws-0-ap-northeast-1.pooler.supabase.com:6543/postgres?sslmode=require"

SQL = r"""
BEGIN;

-- ============================================================================
-- 1. Add 4th tenant: Expert Diagnostic Center (EDC) + login edc@expertdiagnostic.com
-- ============================================================================
INSERT INTO public.hospitals (
  id, name, code, city, state, country, is_active, created_at, updated_at
) VALUES (
  'hosp-edc-7a8b9c0d',
  'Expert Diagnostic Center',
  'EDC',
  'Bangalore',
  'Karnataka',
  'India',
  true,
  now(),
  now()
)
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  code = EXCLUDED.code,
  is_active = true,
  updated_at = now();

DO $$
DECLARE
  v_auth_uid uuid;
  v_pass_hash text;
BEGIN
  v_pass_hash := extensions.crypt('ExpertDiag@2026!', extensions.gen_salt('bf'));

  SELECT id INTO v_auth_uid
  FROM auth.users
  WHERE email = 'edc@expertdiagnostic.com'
  LIMIT 1;

  IF v_auth_uid IS NULL THEN
    v_auth_uid := gen_random_uuid();
    INSERT INTO auth.users (
      instance_id, id, aud, role, email, encrypted_password,
      email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
      confirmation_token, recovery_token, email_change_token_new, email_change,
      email_change_token_current, reauthentication_token, phone_change, phone_change_token,
      is_sso_user, is_anonymous, email_change_confirm_status,
      created_at, updated_at
    ) VALUES (
      '00000000-0000-0000-0000-000000000000',
      v_auth_uid,
      'authenticated',
      'authenticated',
      'edc@expertdiagnostic.com',
      v_pass_hash,
      now(),
      '{"provider":"email","providers":["email"]}'::jsonb,
      jsonb_build_object(
        'sub', v_auth_uid::text,
        'email', 'edc@expertdiagnostic.com',
        'role', 'CRM_EXECUTIVE',
        'full_name', 'Expert Diagnostic Executive',
        'hospital_code', 'EDC',
        'email_verified', true,
        'phone_verified', false
      ),
      '', '', '', '', '', '', '', '',
      false, false, 0,
      now(), now()
    );
  ELSE
    UPDATE auth.users
    SET encrypted_password = v_pass_hash,
        email_confirmed_at = COALESCE(email_confirmed_at, now()),
        raw_user_meta_data = jsonb_build_object(
          'sub', v_auth_uid::text,
          'email', 'edc@expertdiagnostic.com',
          'role', 'CRM_EXECUTIVE',
          'full_name', 'Expert Diagnostic Executive',
          'hospital_code', 'EDC',
          'email_verified', true,
          'phone_verified', false
        ),
        updated_at = now()
    WHERE id = v_auth_uid;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM auth.identities WHERE user_id = v_auth_uid AND provider = 'email'
  ) THEN
    INSERT INTO auth.identities (
      id, user_id, provider_id, provider, identity_data, last_sign_in_at, created_at, updated_at
    ) VALUES (
      gen_random_uuid(),
      v_auth_uid,
      v_auth_uid::text,
      'email',
      jsonb_build_object(
        'sub', v_auth_uid::text,
        'email', 'edc@expertdiagnostic.com',
        'email_verified', true,
        'phone_verified', false
      ),
      now(),
      now(),
      now()
    );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.users WHERE email = 'edc@expertdiagnostic.com') THEN
    INSERT INTO public.users (
      id, email, full_name, hashed_password, role, is_active,
      failed_login_attempts, hospital_id, created_at, updated_at
    ) VALUES (
      'user-edc-7a8b9c0d',
      'edc@expertdiagnostic.com',
      'Expert Diagnostic Executive',
      v_pass_hash,
      'CRM Executive',
      true,
      0,
      'hosp-edc-7a8b9c0d',
      now(),
      now()
    );
  ELSE
    UPDATE public.users
    SET hospital_id = 'hosp-edc-7a8b9c0d',
        role = 'CRM Executive',
        is_active = true,
        updated_at = now()
    WHERE email = 'edc@expertdiagnostic.com';
  END IF;

  INSERT INTO public.profiles (
    id, email, full_name, role, hospital_id, hospital_code, hospital_name, is_active, created_at, updated_at
  ) VALUES (
    v_auth_uid,
    'edc@expertdiagnostic.com',
    'Expert Diagnostic Executive',
    'CRM_EXECUTIVE',
    'hosp-edc-7a8b9c0d',
    'EDC',
    'Expert Diagnostic Center',
    true,
    now(),
    now()
  )
  ON CONFLICT (id) DO UPDATE SET
    email = EXCLUDED.email,
    full_name = EXCLUDED.full_name,
    role = EXCLUDED.role,
    hospital_id = EXCLUDED.hospital_id,
    hospital_code = EXCLUDED.hospital_code,
    hospital_name = EXCLUDED.hospital_name,
    is_active = true,
    updated_at = now();
END $$;

-- ============================================================================
-- 2. Security helper functions (SECURITY DEFINER to avoid RLS recursion)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.get_my_hospital_id()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(
    (SELECT u.hospital_id FROM public.users u WHERE u.email = (auth.jwt() ->> 'email') LIMIT 1),
    (SELECT p.hospital_id FROM public.profiles p WHERE p.id = auth.uid() LIMIT 1)
  );
$$;

CREATE OR REPLACE FUNCTION public.is_super_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.users u
    WHERE u.email = (auth.jwt() ->> 'email')
      AND u.role = 'Super Admin'
  ) OR EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = auth.uid()
      AND p.role = 'SUPER_ADMIN'
  );
$$;

REVOKE ALL ON FUNCTION public.get_my_hospital_id() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_my_hospital_id() TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.is_super_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_super_admin() TO authenticated, service_role;

-- ============================================================================
-- 3. Create public.reminders table + indexes + strict tenant RLS + triggers
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.reminders (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  hospital_id text NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  hospital_code text NOT NULL,
  lead_id text REFERENCES public.leads(id) ON DELETE CASCADE,
  call_id text REFERENCES public.calls(id) ON DELETE SET NULL,
  phone_number text,
  patient_name text,
  reminder_type text NOT NULL CHECK (reminder_type IN ('missed_call', 'followup', 'appointment')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'dismissed')),
  due_at timestamptz NOT NULL DEFAULT now(),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_reminders_hosp_status_due
  ON public.reminders (hospital_id, status, due_at);

CREATE INDEX IF NOT EXISTS idx_reminders_hosp_phone_status
  ON public.reminders (hospital_id, phone_number, status);

CREATE INDEX IF NOT EXISTS idx_reminders_lead_id
  ON public.reminders (lead_id);

CREATE INDEX IF NOT EXISTS idx_reminders_call_id
  ON public.reminders (call_id);

ALTER TABLE public.reminders ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_reminders_isolation ON public.reminders;
CREATE POLICY tenant_reminders_isolation
  ON public.reminders
  AS PERMISSIVE
  FOR ALL
  TO authenticated
  USING (
    hospital_id = public.get_my_hospital_id()
    OR public.is_super_admin()
  )
  WITH CHECK (
    hospital_id = public.get_my_hospital_id()
    OR public.is_super_admin()
  );

-- Trigger (a): Auto-create / auto-complete missed_call reminders from public.calls
CREATE OR REPLACE FUNCTION public.handle_call_reminder_sync()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_hosp_code text;
  v_patient_name text;
  v_phone text;
  v_core10 text;
BEGIN
  IF NEW.hospital_id IS NULL THEN
    RETURN NEW;
  END IF;

  v_phone := COALESCE(NULLIF(trim(NEW.normalized_phone), ''), NULLIF(trim(NEW.phone_number), ''));
  v_core10 := right(regexp_replace(COALESCE(v_phone, ''), '[^0-9]', '', 'g'), 10);

  IF NEW.status IN ('Missed', 'Not Answered', 'Rejected') THEN
    SELECT code INTO v_hosp_code
    FROM public.hospitals
    WHERE id = NEW.hospital_id
    LIMIT 1;
    v_hosp_code := COALESCE(v_hosp_code, 'SSM');

    IF NEW.lead_id IS NOT NULL THEN
      SELECT patient_name INTO v_patient_name
      FROM public.leads
      WHERE id = NEW.lead_id
      LIMIT 1;
    END IF;
    v_patient_name := COALESCE(NULLIF(trim(v_patient_name), ''), 'Missed Call (' || COALESCE(NULLIF(v_core10, ''), COALESCE(v_phone, 'Unknown')) || ')');

    IF NOT EXISTS (
      SELECT 1 FROM public.reminders
      WHERE call_id = NEW.id
        AND reminder_type = 'missed_call'
        AND status = 'pending'
    ) THEN
      INSERT INTO public.reminders (
        hospital_id, hospital_code, lead_id, call_id, phone_number, patient_name,
        reminder_type, status, due_at, notes, created_at, updated_at
      ) VALUES (
        NEW.hospital_id, v_hosp_code, NEW.lead_id, NEW.id, v_phone, v_patient_name,
        'missed_call', 'pending', now(), 'Auto-created from ' || NEW.status || ' call', now(), now()
      );
    END IF;

  ELSIF NEW.status IN ('Callback Done', 'Completed') THEN
    UPDATE public.reminders
    SET status = 'completed',
        completed_at = COALESCE(completed_at, now()),
        updated_at = now()
    WHERE hospital_id = NEW.hospital_id
      AND reminder_type = 'missed_call'
      AND status = 'pending'
      AND (
        call_id = NEW.id
        OR (
          v_core10 <> ''
          AND right(regexp_replace(COALESCE(phone_number, ''), '[^0-9]', '', 'g'), 10) = v_core10
        )
      );
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_calls_auto_reminder ON public.calls;
CREATE TRIGGER trg_calls_auto_reminder
  AFTER INSERT OR UPDATE OF status ON public.calls
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_call_reminder_sync();

-- Trigger (b): Auto-create followup / appointment reminders from public.leads
CREATE OR REPLACE FUNCTION public.handle_lead_reminder_sync()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_type text;
  v_due_at timestamptz;
  v_hosp_code text;
  v_phone text;
BEGIN
  IF NEW.hospital_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.lead_status IN ('Need Followup', 'Follow-up', 'Followup', 'Appointment Booked') THEN
    IF NEW.lead_status = 'Appointment Booked' THEN
      v_type := 'appointment';
      v_due_at := COALESCE(NEW.consultation_date, NEW.next_followup_at, now() + interval '1 day');
    ELSE
      v_type := 'followup';
      v_due_at := COALESCE(NEW.next_followup_at, now() + interval '1 day');
    END IF;

    v_hosp_code := COALESCE(
      NULLIF(trim(NEW.hospital_code), ''),
      (SELECT code FROM public.hospitals WHERE id = NEW.hospital_id LIMIT 1),
      'SSM'
    );
    v_phone := COALESCE(NULLIF(trim(NEW.normalized_phone), ''), NULLIF(trim(NEW.primary_phone), ''));

    IF NOT EXISTS (
      SELECT 1 FROM public.reminders
      WHERE lead_id = NEW.id
        AND reminder_type = v_type
        AND status = 'pending'
    ) THEN
      INSERT INTO public.reminders (
        hospital_id, hospital_code, lead_id, phone_number, patient_name,
        reminder_type, status, due_at, notes, created_at, updated_at
      ) VALUES (
        NEW.hospital_id, v_hosp_code, NEW.id, v_phone, NEW.patient_name,
        v_type, 'pending', v_due_at, 'Auto-created from lead status: ' || NEW.lead_status, now(), now()
      );
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_leads_auto_reminder ON public.leads;
CREATE TRIGGER trg_leads_auto_reminder
  AFTER INSERT OR UPDATE OF lead_status ON public.leads
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_lead_reminder_sync();

-- ============================================================================
-- 4. Tighten security & privacy (RLS + zero anon table access)
-- ============================================================================

-- Restrict public.users SELECT to own row / same hospital (or Super Admin)
DROP POLICY IF EXISTS allow_read_users ON public.users;
DROP POLICY IF EXISTS tenant_read_users ON public.users;
CREATE POLICY tenant_read_users
  ON public.users
  AS PERMISSIVE
  FOR SELECT
  TO authenticated
  USING (
    email = (auth.jwt() ->> 'email')
    OR hospital_id = public.get_my_hospital_id()
    OR public.is_super_admin()
  );

-- Restrict public.profiles SELECT to own row / same hospital (or Super Admin)
DROP POLICY IF EXISTS allow_read_profiles ON public.profiles;
DROP POLICY IF EXISTS tenant_read_profiles ON public.profiles;
CREATE POLICY tenant_read_profiles
  ON public.profiles
  AS PERMISSIVE
  FOR SELECT
  TO authenticated
  USING (
    id = auth.uid()
    OR email = (auth.jwt() ->> 'email')
    OR hospital_id = public.get_my_hospital_id()
    OR public.is_super_admin()
  );

-- public.reviews is a VIEW: enforce security_invoker so underlying table RLS applies
ALTER VIEW public.reviews SET (security_invoker = true);

-- Restrict public.hospitals SELECT to authenticated only (not public/anon)
DROP POLICY IF EXISTS allow_read_hospitals ON public.hospitals;
DROP POLICY IF EXISTS allow_read_hospitals_authenticated ON public.hospitals;
CREATE POLICY allow_read_hospitals_authenticated
  ON public.hospitals
  AS PERMISSIVE
  FOR SELECT
  TO authenticated
  USING (true);

-- Ensure authenticated has full DML on reminders
GRANT SELECT, INSERT, UPDATE, DELETE ON public.reminders TO authenticated, service_role;

-- Revoke ALL table & sequence privileges from anon in public schema
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon;

COMMIT;
"""

def main():
    conn = psycopg2.connect(DB_URL)
    cur = conn.cursor()
    cur.execute(SQL)
    conn.commit()
    print("Migration applied successfully: EDC tenant + reminders table/triggers + RLS & anon lockdown.")
    conn.close()

if __name__ == "__main__":
    main()
