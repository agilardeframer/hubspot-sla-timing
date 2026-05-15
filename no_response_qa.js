/**
 * Reconstructed from transcript evidence (not original source file).
 *
 * KNOWN FROM TRANSCRIPTS:
 * - Runtime: Node.js, built-in modules only (https, fs).
 * - Auth: HUBSPOT_API_KEY env var (Bearer).
 * - Main object: HubSpot leads.
 * - "Unworked" base rule: hs_lead_first_outreach_date is null/unknown.
 * - Output CSV names:
 *   - unworked_leads.csv
 *   - sla_breach_p1.csv
 *   - sla_breach_p2.csv
 *   - sla_breach_p3.csv
 * - SLA thresholds used in the chat:
 *   - P1: 24h
 *   - P2: 48h
 *   - P3: 72h
 * - Cross-check fields discussed:
 *   - hs_lead_outreach_activity_count
 *   - hs_lead_communication_count
 *   - hs_lead_email_count
 *   - hs_lead_call_count
 *   - hs_lead_meeting_count
 * - Open filter field discussed: hs_lead_is_open_v2
 * - Owner assignment comparison field discussed: hubspot_owner_assigneddate
 *
 * INFERRED (verify before relying operationally):
 * - Exact lead properties requested from API.
 * - Exact sorting and reporting columns.
 * - Owner endpoint usage and fallback formatting.
 */

const https = require("https");
const fs = require("fs");

const API_KEY = process.env.HUBSPOT_API_KEY;
if (!API_KEY) {
  console.error("Missing HUBSPOT_API_KEY env var.");
  process.exit(1);
}

const API_HOST = "api.hubapi.com";
const LEADS_PAGE_SIZE = 200;

const SLA_HOURS = {
  P1: 24,
  P2: 48,
  P3: 72,
};

function requestJSON(method, path, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: API_HOST,
        path,
        method,
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json",
        },
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => (raw += chunk));
        res.on("end", () => {
          let parsed = {};
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch (err) {
            return reject(
              new Error(`Invalid JSON response (${res.statusCode}): ${raw.slice(0, 500)}`)
            );
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(
              new Error(
                `HubSpot API ${method} ${path} failed (${res.statusCode}): ${JSON.stringify(parsed).slice(
                  0,
                  500
                )}`
              )
            );
          }
          resolve(parsed);
        });
      }
    );
    req.on("error", reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function parseDate(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function toNumber(value) {
  if (value === null || value === undefined || value === "") return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function csvEscape(v) {
  const s = String(v ?? "");
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function writeCsv(path, rows, headers) {
  const lines = [headers.join(",")];
  for (const row of rows) {
    lines.push(headers.map((h) => csvEscape(row[h])).join(","));
  }
  fs.writeFileSync(path, lines.join("\n"));
}

async function fetchAllOwners() {
  // INFERRED: owner endpoint and fields.
  const owners = new Map();
  let after = undefined;
  while (true) {
    const query = new URLSearchParams({ limit: "500", archived: "false" });
    if (after) query.set("after", after);
    const data = await requestJSON("GET", `/crm/v3/owners/?${query.toString()}`);
    for (const o of data.results || []) {
      const name = [o.firstName, o.lastName].filter(Boolean).join(" ").trim();
      owners.set(String(o.id), name || `ID:${o.id}`);
    }
    const next = data.paging && data.paging.next && data.paging.next.after;
    if (!next) break;
    after = next;
  }
  return owners;
}

async function fetchAllLeads() {
  const properties = [
    // Core
    "hs_lead_name",
    "hs_createdate",
    "hs_lead_first_outreach_date",
    "hs_lead_is_open_v2",
    "hs_lead_is_open",
    "lead_priority",
    "lead_sla_label",
    "hubspot_owner_id",
    "hubspot_owner_assigneddate",
    // Source/context
    "lead_source",
    "hs_lead_source",
    "continent",
    "hs_primary_contact_id",
    "hs_associated_company_name",
    "hs_contact_job_title",
    // Activity counters
    "hs_lead_outreach_activity_count",
    "hs_lead_communication_count",
    "hs_lead_email_count",
    "hs_lead_call_count",
    "hs_lead_meeting_count",
  ];

  const all = [];
  let after = undefined;

  while (true) {
    const body = {
      limit: LEADS_PAGE_SIZE,
      properties,
      after,
    };
    const data = await requestJSON("POST", "/crm/v3/objects/leads/search", body);
    all.push(...(data.results || []));
    const next = data.paging && data.paging.next && data.paging.next.after;
    if (!next) break;
    after = next;
  }
  return all;
}

function isOpenLead(props) {
  const v2 = String(props.hs_lead_is_open_v2 || "").toLowerCase();
  const v1 = String(props.hs_lead_is_open || "").toLowerCase();
  return v2 === "true" || v1 === "true";
}

function getUnworkedReason(props) {
  // KNOWN: first outreach unknown is the main signal.
  if (props.hs_lead_first_outreach_date) return null;
  return "missing_first_outreach_date";
}

function getSlaTier(props) {
  const raw = String(props.lead_sla_label || props.lead_priority || "").toUpperCase();
  if (raw.includes("P1") || raw === "HIGH") return "P1";
  if (raw.includes("P2") || raw === "MEDIUM") return "P2";
  if (raw.includes("P3") || raw === "LOW") return "P3";
  return null;
}

function hoursBetween(start, end) {
  if (!start || !end) return null;
  return (end.getTime() - start.getTime()) / 3_600_000;
}

async function main() {
  console.log("Fetching owners...");
  const ownersById = await fetchAllOwners();

  console.log("Fetching all leads...");
  const leads = await fetchAllLeads();
  console.log(`Fetched ${leads.length} leads.`);

  const now = new Date();
  const openLeads = [];
  const unworked = [];
  const breaches = { P1: [], P2: [], P3: [] };

  let assignedDelayOver24h = 0;
  let assignedDelayOver30d = 0;
  let comparedCreateVsAssign = 0;
  let breachByCreateDate = 0;
  let breachByAssignedDate = 0;

  for (const lead of leads) {
    const p = lead.properties || {};
    if (!isOpenLead(p)) continue;

    openLeads.push(lead);

    const reason = getUnworkedReason(p);
    if (!reason) continue;

    const created = parseDate(p.hs_createdate);
    const assigned = parseDate(p.hubspot_owner_assigneddate);
    const ageHours = hoursBetween(created, now);
    const assignLagHours = assigned && created ? hoursBetween(created, assigned) : null;

    if (assignLagHours !== null && assignLagHours > 24) assignedDelayOver24h++;
    if (assignLagHours !== null && assignLagHours >= 24 * 30) assignedDelayOver30d++;

    const tier = getSlaTier(p);
    const ownerId = p.hubspot_owner_id ? String(p.hubspot_owner_id) : "";
    const ownerName = ownerId ? ownersById.get(ownerId) || `ID:${ownerId}` : "";

    const outreachCount = toNumber(p.hs_lead_outreach_activity_count);
    const commCount = toNumber(p.hs_lead_communication_count);
    const emailCount = toNumber(p.hs_lead_email_count);
    const callCount = toNumber(p.hs_lead_call_count);
    const meetingCount = toNumber(p.hs_lead_meeting_count);

    const row = {
      lead_id: lead.id || "",
      lead_name: p.hs_lead_name || "",
      company_name: p.hs_associated_company_name || "",
      owner: ownerName,
      owner_id: ownerId,
      lead_sla_label: p.lead_sla_label || "",
      lead_priority: p.lead_priority || "",
      lead_source: p.lead_source || "",
      hs_lead_source: p.hs_lead_source || "",
      created_at: p.hs_createdate || "",
      owner_assigned_at: p.hubspot_owner_assigneddate || "",
      first_outreach_date: p.hs_lead_first_outreach_date || "",
      age_hours: ageHours !== null ? ageHours.toFixed(2) : "",
      age_days: ageHours !== null ? (ageHours / 24).toFixed(2) : "",
      assign_lag_hours: assignLagHours !== null ? assignLagHours.toFixed(2) : "",
      hs_lead_outreach_activity_count: outreachCount,
      hs_lead_communication_count: commCount,
      hs_lead_email_count: emailCount,
      hs_lead_call_count: callCount,
      hs_lead_meeting_count: meetingCount,
      strict_zero_activity:
        outreachCount === 0 &&
        commCount === 0 &&
        emailCount === 0 &&
        callCount === 0 &&
        meetingCount === 0
          ? "true"
          : "false",
    };

    unworked.push(row);

    if (tier && ageHours !== null) {
      const threshold = SLA_HOURS[tier];
      if (ageHours > threshold) {
        breaches[tier].push(row);
        breachByCreateDate++;
      }
      if (assigned) {
        const ageFromAssigned = hoursBetween(assigned, now);
        if (ageFromAssigned !== null && ageFromAssigned > threshold) {
          breachByAssignedDate++;
        }
        comparedCreateVsAssign++;
      }
    }
  }

  // Oldest first.
  unworked.sort((a, b) => (parseFloat(b.age_hours) || 0) - (parseFloat(a.age_hours) || 0));
  for (const t of ["P1", "P2", "P3"]) {
    breaches[t].sort((a, b) => (parseFloat(b.age_hours) || 0) - (parseFloat(a.age_hours) || 0));
  }

  const headers = [
    "lead_id",
    "lead_name",
    "company_name",
    "owner",
    "owner_id",
    "lead_sla_label",
    "lead_priority",
    "lead_source",
    "hs_lead_source",
    "created_at",
    "owner_assigned_at",
    "first_outreach_date",
    "age_hours",
    "age_days",
    "assign_lag_hours",
    "hs_lead_outreach_activity_count",
    "hs_lead_communication_count",
    "hs_lead_email_count",
    "hs_lead_call_count",
    "hs_lead_meeting_count",
    "strict_zero_activity",
  ];

  writeCsv("unworked_leads.csv", unworked, headers);
  writeCsv("sla_breach_p1.csv", breaches.P1, headers);
  writeCsv("sla_breach_p2.csv", breaches.P2, headers);
  writeCsv("sla_breach_p3.csv", breaches.P3, headers);

  const zeroActivityUnworked = unworked.filter((r) => r.strict_zero_activity === "true").length;
  const over60d = unworked.filter((r) => Number(r.age_days) >= 60).length;
  const unassigned = unworked.filter((r) => !r.owner_id).length;

  console.log("");
  console.log("=== Reconstructed no_response_qa summary ===");
  console.log(`Total leads scanned: ${leads.length}`);
  console.log(`Open leads: ${openLeads.length}`);
  console.log(`Unworked (no first outreach): ${unworked.length}`);
  console.log(`Unworked with strict zero activity counters: ${zeroActivityUnworked}`);
  console.log(`Unworked 60+ days old: ${over60d}`);
  console.log(`Unworked unassigned: ${unassigned}`);
  console.log(`SLA breaches P1 (>24h): ${breaches.P1.length}`);
  console.log(`SLA breaches P2 (>48h): ${breaches.P2.length}`);
  console.log(`SLA breaches P3 (>72h): ${breaches.P3.length}`);
  console.log(
    `Create-date breaches vs assigned-date breaches (comparable set): ${breachByCreateDate} vs ${breachByAssignedDate} (n=${comparedCreateVsAssign})`
  );
  console.log(`Assigned >24h after create: ${assignedDelayOver24h}`);
  console.log(`Assigned >=30d after create: ${assignedDelayOver30d}`);
  console.log("");
  console.log("CSV outputs written:");
  console.log("- unworked_leads.csv");
  console.log("- sla_breach_p1.csv");
  console.log("- sla_breach_p2.csv");
  console.log("- sla_breach_p3.csv");
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});

