# HubSpot SLA Timing Scripts

Scripts to backfill and QA HubSpot sales-response SLA data.

## Included scripts

- `first_sales_response_backfill.py`
  - Pulls contacts + engagements from HubSpot
  - Computes first real sales response timing
  - Applies SLA cleanup rules
  - Writes `first_sales_response_backfill_reconstructed.csv`
- `no_response_qa.js`
  - Pulls HubSpot leads
  - Identifies unworked/open leads
  - Writes:
    - `unworked_leads.csv`
    - `sla_breach_p1.csv`
    - `sla_breach_p2.csv`
    - `sla_breach_p3.csv`

## SLA logic (backfill script)

- Outbound emails only
- If first response is over 168 hours, response-time hours are left blank
- If source is OFFLINE and first activity is under 60 seconds, uses second activity
- Inbound fast responses are kept

## Requirements

- Python 3.9+
- Node.js 18+
- HubSpot Private App token in env var:
  - `HUBSPOT_API_KEY`

Install Python dependency:

```bash
pip install -r requirements.txt
```

## Run

Backfill SLA timing CSV:

```bash
HUBSPOT_API_KEY="your_token" python3 first_sales_response_backfill.py
```

QA unworked/SLA breach leads:

```bash
HUBSPOT_API_KEY="your_token" node no_response_qa.js
```

## Notes

- These files are reconstructed from prior working sessions and validated for syntax/runtime shape.
- Do not commit tokens or generated CSVs with sensitive data.
