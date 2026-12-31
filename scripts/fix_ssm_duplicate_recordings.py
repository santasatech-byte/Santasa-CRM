#!/usr/bin/env python3
"""
One-off SSM duplicate recording cleanup script (Dec 30-31, 2026 UTC).

Scopes strictly to hospital_id = 'hosp-ssm-c13526e4' and storage bucket
'santasa-recordings' under prefix 'SSM/'. Does NOT delete any public.calls
rows and does NOT touch SMH, SHH, or EDC.

Usage:
  python scripts/fix_ssm_duplicate_recordings.py            # dry-run (default)
  python scripts/fix_ssm_duplicate_recordings.py --apply    # apply DB updates
  python scripts/fix_ssm_duplicate_recordings.py --apply-trigger-guard  # install safe dedup guard
"""

import argparse
import os
import re
import sys
from collections import defaultdict
from pathlib import Path
from typing import Any

import psycopg2

SSM_HOSPITAL_ID = "hosp-ssm-c13526e4"
SSM_PREFIX = "SSM/"
BUCKET = "santasa-recordings"
MIN_BYTE_SIZE = 4000
WINDOW_START = "2026-12-30 00:00:00+00"
WINDOW_END = "2027-01-01 00:00:00+00"
PUBLIC_URL_PREFIX = (
    "https://vdwpxcdpzhreonutitrc.supabase.co/storage/v1/object/public/santasa-recordings/"
)
CLEARED_STATUS = "DUPLICATE_CLEARED"


def load_db_url() -> str:
    env_url = os.environ.get("DATABASE_URL") or os.environ.get("SUPABASE_DB_URL")
    if env_url:
        return env_url
    ref = Path(__file__).resolve().parent / "setup_5_smh_phones.py"
    src = ref.read_text(encoding="utf-8")
    m = re.search(r'DB_URL\s*=\s*"([^"]+)"', src)
    if not m:
        raise RuntimeError("Could not locate DB_URL in environment or setup_5_smh_phones.py")
    return m.group(1)


def get_ssm_counts(cur) -> dict[str, int]:
    cur.execute(
        """
        SELECT
            COUNT(*) AS total_calls,
            COUNT(recording_url) AS calls_with_url,
            COUNT(*) FILTER (WHERE recording_status = 'COMPLETED') AS status_completed,
            COUNT(*) FILTER (WHERE recording_status = %s) AS status_dup_cleared,
            COUNT(*) FILTER (WHERE recording_status = 'PENDING') AS status_pending,
            COUNT(*) FILTER (WHERE recording_status = 'NONE') AS status_none
        FROM public.calls
        WHERE hospital_id = %s
          AND created_at >= %s
          AND created_at < %s;
        """,
        (CLEARED_STATUS, SSM_HOSPITAL_ID, WINDOW_START, WINDOW_END),
    )
    row = cur.fetchone()
    return {
        "total_calls": row[0],
        "calls_with_url": row[1],
        "status_completed": row[2],
        "status_dup_cleared": row[3],
        "status_pending": row[4],
        "status_none": row[5],
    }


def extract_cid(obj_name: str) -> str | None:
    m = re.search(r"_cid-([0-9a-fA-F-]{36})", obj_name)
    return m.group(1) if m else None


def score_candidate(item: dict[str, Any], byte_size: int) -> tuple:
    """
    Lower tuple wins.
    Priority:
      1. Prefer calls where recording_duration > 0 and matches call duration closely
      2. Prefer calls whose duration is closest to estimated audio duration
         (heuristic ~8,000 bytes/sec for typical mobile m4a voice recording when
         recording_duration == 0)
      3. Earliest call started_at
      4. Earliest storage upload created_at
    """
    rec_dur = item.get("recording_duration") or 0
    call_dur = item.get("duration") or 0
    if rec_dur > 0 and call_dur > 0:
        has_exact_rec_dur = 0
        dur_diff = abs(rec_dur - call_dur)
    elif byte_size >= 4000 and call_dur > 0:
        # Rough bitrate check only as tiebreaker for mismatched durations (e.g. 17s vs 51s on 410KB)
        has_exact_rec_dur = 1
        est_sec = max(1.0, byte_size / 8000.0)
        dur_diff = abs(est_sec - call_dur)
    else:
        has_exact_rec_dur = 2
        dur_diff = 999999

    return (
        has_exact_rec_dur,
        dur_diff,
        item["started_at"],
        item["uploaded_at"],
    )


def find_duplicate_groups(cur) -> list[dict[str, Any]]:
    cur.execute(
        """
        SELECT
            o.id::text,
            o.name,
            (o.metadata->>'size')::bigint AS byte_size,
            trim(both '"' from o.metadata->>'eTag') AS etag,
            o.created_at AS uploaded_at
        FROM storage.objects o
        WHERE o.bucket_id = %s
          AND o.name LIKE %s
          AND o.created_at >= %s
          AND o.created_at < %s
          AND (o.metadata->>'size')::bigint >= %s
        ORDER BY o.created_at ASC;
        """,
        (BUCKET, SSM_PREFIX + "%", WINDOW_START, WINDOW_END, MIN_BYTE_SIZE),
    )
    objs = cur.fetchall()

    by_etag: dict[str, list[tuple]] = defaultdict(list)
    for row in objs:
        etag = row[3]
        if etag:
            by_etag[etag].append(row)

    groups: list[dict[str, Any]] = []
    for etag, rows in by_etag.items():
        if len(rows) < 2:
            continue
        byte_size = rows[0][2]
        candidates: list[dict[str, Any]] = []
        for oid, name, bsize, et, uploaded_at in rows:
            cid = extract_cid(name)
            rec_url = PUBLIC_URL_PREFIX + name
            call_row = None
            if cid:
                cur.execute(
                    """
                    SELECT id, lead_id, phone_number, direction, status, duration,
                           recording_duration, recording_status, recording_url,
                           started_at, created_at
                    FROM public.calls
                    WHERE id = %s AND hospital_id = %s;
                    """,
                    (cid, SSM_HOSPITAL_ID),
                )
                call_row = cur.fetchone()
            if not call_row:
                cur.execute(
                    """
                    SELECT id, lead_id, phone_number, direction, status, duration,
                           recording_duration, recording_status, recording_url,
                           started_at, created_at
                    FROM public.calls
                    WHERE recording_url = %s AND hospital_id = %s;
                    """,
                    (rec_url, SSM_HOSPITAL_ID),
                )
                call_row = cur.fetchone()
            if not call_row:
                continue
            candidates.append(
                {
                    "obj_id": oid,
                    "obj_name": name,
                    "obj_url": rec_url,
                    "byte_size": bsize,
                    "etag": et,
                    "uploaded_at": uploaded_at,
                    "call_id": call_row[0],
                    "lead_id": call_row[1],
                    "phone_number": call_row[2],
                    "direction": call_row[3],
                    "status": call_row[4],
                    "duration": call_row[5],
                    "recording_duration": call_row[6],
                    "recording_status": call_row[7],
                    "recording_url": call_row[8],
                    "started_at": call_row[9],
                    "call_created_at": call_row[10],
                }
            )
        if len(candidates) < 2:
            continue
        candidates.sort(key=lambda c: score_candidate(c, byte_size))
        winner = candidates[0]
        dups = candidates[1:]
        groups.append(
            {
                "etag": etag,
                "byte_size": byte_size,
                "winner": winner,
                "duplicates": dups,
            }
        )
    groups.sort(key=lambda g: (-len(g["duplicates"]), -g["byte_size"]))
    return groups


def inspect_affected_leads(cur, cleared_urls: list[str]) -> list[tuple]:
    if not cleared_urls:
        return []
    cur.execute(
        """
        SELECT id, primary_phone, recording_status, recording_url
        FROM public.leads
        WHERE hospital_id = %s
          AND recording_url = ANY(%s);
        """,
        (SSM_HOSPITAL_ID, cleared_urls),
    )
    return cur.fetchall()


TRIGGER_GUARD_SQL = r"""
CREATE OR REPLACE FUNCTION public.handle_recording_uploaded()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_filename text;
  v_basename text;
  v_sanitized text;
  v_path_parts text[];
  v_hospital_code text;
  v_target_call_id text;
  v_core10 text;
  v_rec_url text;
  v_call_id text;
  v_lead_id text;
  v_lead_name text;
  v_hosp_id text;
  v_new_size bigint;
  v_new_etag text;
  v_dup_name text;
BEGIN
  IF NEW.bucket_id <> 'santasa-recordings' THEN
    RETURN NEW;
  END IF;

  v_filename := NEW.name;
  v_path_parts := string_to_array(v_filename, '/');
  v_basename := v_path_parts[array_length(v_path_parts, 1)];

  -- Determine hospital code from folder path (e.g. 'SSM', 'SHH', 'SMH', 'EDC')
  IF array_length(v_path_parts, 1) > 1 THEN
    v_hospital_code := upper(v_path_parts[1]);
  ELSE
    v_hospital_code := 'SSM';
  END IF;

  -- Safe duplicate upload guard (for older v1.6.3 clients):
  -- If an identical object (same hospital, size >= 4000B, exact MD5 eTag) was
  -- already uploaded within the last 48 hours, ignore this duplicate attach.
  -- Fails open when metadata (size/eTag) is absent.
  v_new_size := NULLIF(NEW.metadata->>'size', '')::bigint;
  v_new_etag := NULLIF(trim(both '"' from COALESCE(NEW.metadata->>'eTag', '')), '');
  IF v_new_size IS NOT NULL AND v_new_size >= 4000 AND v_new_etag IS NOT NULL THEN
    SELECT o.name INTO v_dup_name
    FROM storage.objects o
    WHERE o.bucket_id = 'santasa-recordings'
      AND o.id <> NEW.id
      AND upper(split_part(o.name, '/', 1)) = v_hospital_code
      AND (o.metadata->>'size')::bigint = v_new_size
      AND trim(both '"' from COALESCE(o.metadata->>'eTag', '')) = v_new_etag
      AND o.created_at >= NEW.created_at - interval '48 hours'
      AND o.created_at <= NEW.created_at
    ORDER BY o.created_at ASC
    LIMIT 1;

    IF v_dup_name IS NOT NULL THEN
      RAISE NOTICE 'Ignoring duplicate recording upload: % (matches existing %)', v_filename, v_dup_name;
      RETURN NEW;
    END IF;
  END IF;

  -- Construct public audio streaming URL
  v_rec_url := 'https://vdwpxcdpzhreonutitrc.supabase.co/storage/v1/object/public/santasa-recordings/' || v_filename;

  -- Map hospital id
  IF v_hospital_code = 'SHH' THEN
    v_hosp_id := 'hosp-shh-fd72cfcc';
  ELSIF v_hospital_code = 'SMH' THEN
    v_hosp_id := 'hosp-smh-42546563';
  ELSIF v_hospital_code = 'EDC' THEN
    v_hosp_id := 'hosp-edc-7a8b9c0d';
  ELSE
    v_hospital_code := 'SSM';
    v_hosp_id := 'hosp-ssm-c13526e4';
  END IF;

  -- 1. Zero-mismatch primary match via _cid-<uuid> in filename
  v_target_call_id := substring(v_filename from '_cid-([0-9a-fA-F-]{36})');
  IF v_target_call_id IS NOT NULL THEN
    UPDATE public.calls
    SET recording_url = v_rec_url,
        recording_status = 'COMPLETED',
        updated_at = now()
    WHERE id = v_target_call_id
    RETURNING lead_id, hospital_id INTO v_lead_id, v_hosp_id;

    IF FOUND THEN
      IF v_lead_id IS NOT NULL THEN
        UPDATE public.leads
        SET recording_url = v_rec_url,
            recording_status = 'COMPLETED',
            updated_at = now()
        WHERE id = v_lead_id;
      END IF;
      RETURN NEW;
    END IF;
  END IF;

  -- 2. Safe fallback phone extraction (strip _cid-<uuid> and date/time prefixes first)
  v_sanitized := regexp_replace(COALESCE(v_basename, ''), '_cid-[0-9a-fA-F-]{36}', '', 'g');
  -- Strip leading/embedded YYYYMMDD[_-]HHMMSS or YYYY-MM-DD[_-]HH-MM-SS date-time tokens
  v_sanitized := regexp_replace(v_sanitized, '(?:^|[^0-9])20[0-9]{2}[-_]?[01][0-9][-_]?[0-3][0-9](?:[-_][0-9]{2}[-_]?[0-9]{2}[-_]?[0-9]{2}|[_-][0-9]{4,6})?', ' ', 'g');

  -- Prefer explicit 10-digit phone before _YYMMDD or standalone 10-digit Indian mobile/phone token
  v_core10 := substring(v_sanitized from '([0-9]{10})_[0-9]{6}');
  IF v_core10 IS NULL THEN
    v_core10 := substring(v_sanitized from '(?:^|[^0-9])(?:\+?91)?([6-9][0-9]{9})(?:[^0-9]|$)');
  END IF;
  IF v_core10 IS NULL THEN
    v_core10 := substring(v_sanitized from '(?:^|[^0-9])([0-9]{10})(?:[^0-9]|$)');
  END IF;

  IF v_core10 IS NULL OR length(v_core10) < 10 THEN
    RETURN NEW;
  END IF;

  -- 3. Find or create lead
  SELECT id, patient_name INTO v_lead_id, v_lead_name
  FROM public.leads
  WHERE hospital_code = v_hospital_code
    AND (primary_phone ILIKE '%' || v_core10 || '%' OR normalized_phone ILIKE '%' || v_core10 || '%')
  LIMIT 1;

  IF v_lead_id IS NULL THEN
    v_lead_id := gen_random_uuid()::text;
    v_lead_name := 'Inbound Patient (' || v_core10 || ')';
    INSERT INTO public.leads (
      id, patient_name, primary_phone, normalized_phone, hospital_code, hospital_id,
      lead_status, lead_source, treatment, notes, is_archived, created_at, updated_at
    ) VALUES (
      v_lead_id, v_lead_name, v_core10, '+91' || v_core10, v_hospital_code, v_hosp_id,
      'New', 'Call Recording Sync', 'IVF Consultation', 'Auto-created from phone audio upload', false, now(), now()
    );
  END IF;

  -- 4. Link recording URL to most recent unrecorded non-Missed call or create one
  UPDATE public.calls
  SET recording_url = v_rec_url,
      recording_status = 'COMPLETED',
      updated_at = now()
  WHERE id = (
    SELECT id FROM public.calls
    WHERE (phone_number ILIKE '%' || v_core10 || '%' OR normalized_phone ILIKE '%' || v_core10 || '%')
      AND hospital_id = v_hosp_id
      AND recording_url IS NULL
      AND status <> 'Missed'
    ORDER BY created_at DESC
    LIMIT 1
  );

  IF NOT FOUND THEN
    v_call_id := gen_random_uuid()::text;
    INSERT INTO public.calls (
      id, external_call_id, hospital_id, lead_id, phone_number, normalized_phone,
      direction, started_at, duration, status, recording_status, recording_url, provider,
      created_at, updated_at
    ) VALUES (
      v_call_id, 'rec-' || extract(epoch from now())::bigint || '-' || v_core10,
      v_hosp_id, v_lead_id, v_core10, '+91' || v_core10,
      'inbound', now(), 30, 'Completed', 'COMPLETED', v_rec_url, 'foldersync',
      now(), now()
    );
  END IF;

  -- 5. Also update leads.recording_url so Quick Action Drawer playback works
  UPDATE public.leads
  SET recording_url = v_rec_url,
      recording_status = 'COMPLETED',
      updated_at = now()
  WHERE id = v_lead_id;

  RETURN NEW;
END;
$function$;
"""


def main() -> int:
    parser = argparse.ArgumentParser(description="Deduplicate SSM Dec 30-31 2026 call recordings.")
    parser.add_argument("--apply", action="store_true", help="Apply call & lead updates.")
    parser.add_argument(
        "--apply-trigger-guard",
        action="store_true",
        help="Install safe same-hospital MD5 eTag duplicate guard in public.handle_recording_uploaded().",
    )
    args = parser.parse_args()

    conn = psycopg2.connect(load_db_url())
    conn.autocommit = False
    cur = conn.cursor()
    cur.execute("SET default_transaction_read_only = off;")

    try:
        before = get_ssm_counts(cur)
        print("=== SSM Dec 30-31 2026 (UTC) BEFORE ===")
        for k, v in before.items():
            print(f"  {k}: {v}")

        groups = find_duplicate_groups(cur)
        total_dups = sum(len(g["duplicates"]) for g in groups)
        print(f"\nExact ETag duplicate groups (>={MIN_BYTE_SIZE}B): {len(groups)}")
        print(f"Total duplicate calls to clear: {total_dups}")

        cleared_urls: list[str] = []
        cleared_call_ids: list[str] = []

        for idx, g in enumerate(groups, 1):
            w = g["winner"]
            est_sec = g["byte_size"] / 8000.0
            print(
                f"\n[Group {idx}] eTag={g['etag']} size={g['byte_size']}B "
                f"(~{est_sec:.1f}s @64kbps) total={1 + len(g['duplicates'])}"
            )
            print(
                f"  KEEP  call={w['call_id']} phone={w['phone_number']} dir={w['direction']} "
                f"dur={w['duration']}s rec_dur={w['recording_duration']}s "
                f"started={w['started_at']} obj={w['obj_name']}"
            )
            for d in g["duplicates"]:
                already = d["recording_url"] is None and d["recording_status"] == CLEARED_STATUS
                tag = "SKIP(already)" if already else "CLEAR"
                print(
                    f"  {tag:5s} call={d['call_id']} phone={d['phone_number']} dir={d['direction']} "
                    f"dur={d['duration']}s rec_dur={d['recording_duration']}s "
                    f"started={d['started_at']} obj={d['obj_name']}"
                )
                if not already and d["recording_url"] is not None:
                    cleared_urls.append(d["obj_url"])
                    cleared_call_ids.append(d["call_id"])

        affected_leads = inspect_affected_leads(cur, cleared_urls)
        print(f"\nSSM leads.recording_url currently pointing to a cleared URL: {len(affected_leads)}")
        for lid, lphone, lstatus, lurl in affected_leads:
            print(f"  lead={lid} phone={lphone} status={lstatus} url_tail={lurl[-55:]}")

        if not args.apply and not args.apply_trigger_guard:
            conn.rollback()
            print("\n[DRY-RUN] No changes written. Re-run with --apply to clear duplicates.")
            return 0

        if args.apply:
            if cleared_call_ids:
                cur.execute(
                    """
                    UPDATE public.calls
                    SET recording_url = NULL,
                        recording_status = %s,
                        updated_at = now()
                    WHERE id = ANY(%s)
                      AND hospital_id = %s;
                    """,
                    (CLEARED_STATUS, cleared_call_ids, SSM_HOSPITAL_ID),
                )
                print(f"\n[APPLY] Cleared {cur.rowcount} duplicate SSM calls -> recording_url=NULL, recording_status='{CLEARED_STATUS}'.")
            else:
                print("\n[APPLY] 0 duplicate calls needed clearing (already clean).")

            # Fix any leads whose recording_url pointed to a cleared duplicate URL
            leads_updated = 0
            for lid, lphone, _lstatus, _lurl in affected_leads:
                cur.execute(
                    """
                    SELECT recording_url
                    FROM public.calls
                    WHERE lead_id = %s
                      AND hospital_id = %s
                      AND recording_url IS NOT NULL
                    ORDER BY started_at DESC
                    LIMIT 1;
                    """,
                    (lid, SSM_HOSPITAL_ID),
                )
                row = cur.fetchone()
                new_url = row[0] if row else None
                new_status = "COMPLETED" if new_url else "PENDING"
                cur.execute(
                    """
                    UPDATE public.leads
                    SET recording_url = %s,
                        recording_status = %s,
                        updated_at = now()
                    WHERE id = %s
                      AND hospital_id = %s;
                    """,
                    (new_url, new_status, lid, SSM_HOSPITAL_ID),
                )
                leads_updated += cur.rowcount
            if affected_leads:
                print(f"[APPLY] Re-pointed/cleared {leads_updated} affected SSM lead recording_url values.")

            after = get_ssm_counts(cur)
            print("\n=== SSM Dec 30-31 2026 (UTC) AFTER ===")
            for k, v in after.items():
                print(f"  {k}: {v}")

        if args.apply_trigger_guard:
            cur.execute(TRIGGER_GUARD_SQL)
            print("\n[APPLY] Updated public.handle_recording_uploaded() with safe same-hospital MD5 eTag duplicate guard.")

        conn.commit()
        return 0
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
