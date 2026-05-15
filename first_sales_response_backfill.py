#!/usr/bin/env python3
"""
Reconstructed HubSpot SLA backfill script.

Purpose
- Compute first real sales response per contact.
- Output CSV for HubSpot import with columns:
  Email, Date of First Sales Response, First Sales Response Time New, Type, Total Activities

Known requirements from prior transcript/doc context
- Auth via HUBSPOT_API_KEY env var (Private App token).
- Uses HubSpot CRM + engagement APIs.
- Applies SLA filtering rules:
  1) Outbound emails only.
  2) If first response > 168h from contact creation, leave response-time hours blank.
  3) If source is OFFLINE and first activity < 60s from create, skip to 2nd activity.
  4) Inbound < 60s are kept.

Notes
- This is a reconstructed implementation (not byte-identical to original).
"""

from __future__ import annotations

import csv
import os
import sys
import time
from collections import Counter, defaultdict
from datetime import datetime, timezone
from typing import Dict, List, Optional, Tuple

import requests


API_BASE = "https://api.hubapi.com"
TOKEN = os.getenv("HUBSPOT_API_KEY")
if not TOKEN:
    print("Missing HUBSPOT_API_KEY env var.")
    sys.exit(1)

HEADERS = {
    "Authorization": f"Bearer {TOKEN}",
    "Content-Type": "application/json",
}

INBOUND_SOURCES = {
    "DIRECT_TRAFFIC",
    "ORGANIC_SEARCH",
    "PAID_SEARCH",
    "REFERRALS",
    "SOCIAL_MEDIA",
    "EMAIL_MARKETING",
    "PAID_SOCIAL",
    "OTHER_CAMPAIGNS",
}


def hubspot_get(path: str, params: Optional[Dict] = None) -> Dict:
    r = requests.get(f"{API_BASE}{path}", headers=HEADERS, params=params, timeout=60)
    if not r.ok:
        raise RuntimeError(f"GET {path} failed {r.status_code}: {r.text[:500]}")
    return r.json()


def hubspot_post(path: str, body: Dict) -> Dict:
    r = requests.post(f"{API_BASE}{path}", headers=HEADERS, json=body, timeout=60)
    if not r.ok:
        raise RuntimeError(f"POST {path} failed {r.status_code}: {r.text[:500]}")
    return r.json()


def parse_iso(ts: Optional[str]) -> Optional[datetime]:
    if not ts:
        return None
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except Exception:
        return None


def fmt_hubspot_dt(dt: datetime) -> str:
    # Matches prior import format (MM/DD/YYYY HH:MM)
    return dt.astimezone(timezone.utc).strftime("%m/%d/%Y %H:%M")


def fetch_all_contacts() -> List[Dict]:
    # Includes fields needed for source + create-date logic.
    props = [
        "email",
        "createdate",
        "hs_analytics_source",
        "hs_analytics_source_data_1",
    ]
    all_rows: List[Dict] = []
    after = None
    while True:
        body = {"limit": 200, "properties": props}
        if after:
            body["after"] = after
        data = hubspot_post("/crm/v3/objects/contacts/search", body)
        all_rows.extend(data.get("results", []))
        after = ((data.get("paging") or {}).get("next") or {}).get("after")
        if not after:
            break
    return all_rows


def fetch_contact_ids_for_engagement_type(obj_type: str) -> Dict[str, List[str]]:
    """
    Returns map: contact_id -> list of engagement IDs
    obj_type examples: 'calls', 'meetings', 'emails'
    """
    out: Dict[str, List[str]] = defaultdict(list)
    after = None
    while True:
        params = {"limit": 100, "archived": "false"}
        if after:
            params["after"] = after
        data = hubspot_get(f"/crm/v3/objects/{obj_type}", params=params)
        rows = data.get("results", [])
        if not rows:
            break

        batch_inputs = [{"id": row["id"]} for row in rows]
        assoc = hubspot_post(
            f"/crm/v4/associations/{obj_type}/contacts/batch/read",
            {"inputs": batch_inputs},
        )
        for block in assoc.get("results", []):
            eid = block.get("from", {}).get("id")
            for to in block.get("to", []):
                cid = to.get("toObjectId")
                if eid and cid:
                    out[str(cid)].append(str(eid))

        after = ((data.get("paging") or {}).get("next") or {}).get("after")
        if not after:
            break
        time.sleep(0.05)
    return out


def fetch_engagement_details(obj_type: str, ids: List[str], properties: List[str]) -> Dict[str, Dict]:
    """
    Batch read object details for IDs.
    Returns map id -> properties dict.
    """
    result: Dict[str, Dict] = {}
    chunk_size = 100
    for i in range(0, len(ids), chunk_size):
        chunk = ids[i : i + chunk_size]
        data = hubspot_post(
            f"/crm/v3/objects/{obj_type}/batch/read",
            {
                "properties": properties,
                "inputs": [{"id": x} for x in chunk],
            },
        )
        for row in data.get("results", []):
            result[str(row["id"])] = row.get("properties", {})
        time.sleep(0.05)
    return result


def main() -> None:
    print("Fetching contacts...")
    contacts = fetch_all_contacts()
    print(f"Contacts fetched: {len(contacts)}")

    contact_meta: Dict[str, Dict] = {}
    email_to_contact_id: Dict[str, str] = {}
    for c in contacts:
        cid = str(c["id"])
        p = c.get("properties", {})
        email = (p.get("email") or "").strip().lower()
        if not email:
            continue
        contact_meta[cid] = {
            "email": email,
            "createdate": p.get("createdate"),
            "source": (p.get("hs_analytics_source") or "").upper(),
            "source_detail": p.get("hs_analytics_source_data_1") or "",
        }
        email_to_contact_id[email] = cid

    print("Fetching engagement associations (calls/meetings/emails)...")
    calls_assoc = fetch_contact_ids_for_engagement_type("calls")
    meetings_assoc = fetch_contact_ids_for_engagement_type("meetings")
    emails_assoc = fetch_contact_ids_for_engagement_type("emails")

    all_call_ids = sorted({eid for ids in calls_assoc.values() for eid in ids})
    all_meeting_ids = sorted({eid for ids in meetings_assoc.values() for eid in ids})
    all_email_ids = sorted({eid for ids in emails_assoc.values() for eid in ids})

    print(
        f"Engagement IDs -> calls: {len(all_call_ids)}, meetings: {len(all_meeting_ids)}, emails: {len(all_email_ids)}"
    )

    print("Fetching engagement details...")
    call_props = fetch_engagement_details("calls", all_call_ids, ["hs_timestamp"])
    meeting_props = fetch_engagement_details("meetings", all_meeting_ids, ["hs_timestamp"])
    email_props = fetch_engagement_details("emails", all_email_ids, ["hs_timestamp", "hs_email_direction"])

    # Build contact activity timeline.
    contact_activities: Dict[str, List[Tuple[datetime, str]]] = defaultdict(list)

    for cid, ids in calls_assoc.items():
        for eid in ids:
            ts = parse_iso((call_props.get(eid) or {}).get("hs_timestamp"))
            if ts:
                contact_activities[cid].append((ts, "calls"))

    for cid, ids in meetings_assoc.items():
        for eid in ids:
            ts = parse_iso((meeting_props.get(eid) or {}).get("hs_timestamp"))
            if ts:
                contact_activities[cid].append((ts, "meetings"))

    # Outbound-only emails.
    for cid, ids in emails_assoc.items():
        for eid in ids:
            p = email_props.get(eid) or {}
            if (p.get("hs_email_direction") or "").upper() != "EMAIL":
                continue
            ts = parse_iso(p.get("hs_timestamp"))
            if ts:
                contact_activities[cid].append((ts, "emails"))

    results = []
    stats = Counter()
    type_counts = Counter()

    for cid, acts in contact_activities.items():
        meta = contact_meta.get(cid)
        if not meta:
            continue
        created = parse_iso(meta.get("createdate"))
        if not created:
            stats["skip_missing_createdate"] += 1
            continue

        acts = sorted(acts, key=lambda x: x[0])
        if not acts:
            stats["skip_no_activity"] += 1
            continue

        first_idx = 0
        first_dt, first_type = acts[first_idx]

        # <60s OFFLINE fallback -> use 2nd activity if present.
        first_delta_sec = (first_dt - created).total_seconds()
        if meta["source"] == "OFFLINE" and first_delta_sec < 60:
            if len(acts) >= 2:
                first_idx = 1
                first_dt, first_type = acts[first_idx]
                stats["offline_under_60_used_second_activity"] += 1
            else:
                stats["skip_offline_under_60_only_one_activity"] += 1
                continue

        hours = (first_dt - created).total_seconds() / 3600

        # >7d stale exclusion on hours field only.
        hours_value = ""
        if hours <= 168:
            hours_value = round(hours, 2)
        else:
            stats["stale_over_7d_blank_hours"] += 1

        if meta["source"] in INBOUND_SOURCES and hours < 1:
            stats["inbound_fast_kept"] += 1

        type_counts[first_type] += 1
        results.append(
            {
                "Email": meta["email"],
                "Date of First Sales Response": fmt_hubspot_dt(first_dt),
                "First Sales Response Time New": hours_value,
                "Type": first_type,
                "Total Activities": len(acts),
            }
        )

    out_file = "first_sales_response_backfill_reconstructed.csv"
    with open(out_file, "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(
            f,
            fieldnames=[
                "Email",
                "Date of First Sales Response",
                "First Sales Response Time New",
                "Type",
                "Total Activities",
            ],
        )
        writer.writeheader()
        writer.writerows(results)

    print("")
    print("Backfill complete.")
    print(f"Output: {out_file}")
    print(f"Rows: {len(results)}")
    print("First activity type breakdown:")
    for k, v in sorted(type_counts.items()):
        print(f"  {k}: {v}")
    print("Rule counters:")
    for k, v in sorted(stats.items()):
        print(f"  {k}: {v}")


if __name__ == "__main__":
    main()

