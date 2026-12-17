// One-time back-fill of the serial numbers typed under items in old Tally invoices.
//
// Runs at the end of each daily sync (inside its sync turn). For every loaded company it
// asks the CRM for the next month to re-send, going back from today to the oldest invoice
// the CRM already holds, and reports each month back. The CRM keeps the progress, so a
// restart, a closed Tally or a new machine simply carries on. Nothing here ever throws.
//
// .env (all optional):
//   SERIAL_BACKFILL_ENABLED=false          switch it off
//   SERIAL_BACKFILL_MONTHS_PER_RUN=3       months per company per daily sync
//   SERIAL_BACKFILL_MAX_MINUTES=10         time limit per daily sync

import {
  claimSerialBackfillInCrm,
  completeSerialBackfillInCrm,
} from "./crm.client";
import { syncSalesVouchersForSerialBackfill } from "./historical-transactions.service";

type Company = { name: string; guid?: string | null };

const OFFLINE_RETRY_MS = 6 * 60 * 60 * 1000;

let active = false;
let crmMissingSince = 0;

const numberEnv = (name: string, fallback: number, min: number, max: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
};

const isEnabled = () =>
  !["0", "false", "no", "n"].includes(
    String(process.env.SERIAL_BACKFILL_ENABLED ?? "true").trim().toLowerCase(),
  );

const httpStatus = (error: any) => Number(error?.response?.status || 0);

const errorText = (error: any) =>
  String(error?.response?.data?.message || error?.message || error || "unknown").slice(0, 1000);

export function isSerialBackfillActive() {
  return active;
}

/** One step of the back-fill for every company; returns what was done. */
export async function runSerialBackfillStep(companies: Company[]) {
  const summary: Array<Record<string, any>> = [];
  if (!isEnabled() || active || !companies?.length) return summary;
  if (crmMissingSince && Date.now() - crmMissingSince < OFFLINE_RETRY_MS) return summary;

  const monthsPerRun = numberEnv("SERIAL_BACKFILL_MONTHS_PER_RUN", 3, 1, 24);
  const deadline = Date.now() + numberEnv("SERIAL_BACKFILL_MAX_MINUTES", 10, 1, 120) * 60_000;
  active = true;

  try {
    const seen = new Set<string>();
    for (const company of companies) {
      const key = (company.guid || company.name || "").toLowerCase();
      if (!company.name || seen.has(key)) continue;
      seen.add(key);

      for (let month = 0; month < monthsPerRun && Date.now() < deadline; month++) {
        let claim;
        try {
          claim = await claimSerialBackfillInCrm({ companyName: company.name, companyGuid: company.guid });
        } catch (error: any) {
          if (httpStatus(error) === 404) {
            // CRM without the back-fill yet: try again in a few hours.
            crmMissingSince = Date.now();
            console.warn("[SERIAL BACKFILL] CRM does not support it yet; skipped");
            return summary;
          }
          console.warn(`[SERIAL BACKFILL] ${company.name}: could not ask the CRM:`, errorText(error));
          break;
        }

        if (!claim || claim.action !== "sync") {
          if (claim?.action === "wait") {
            summary.push({ company: company.name, action: "wait", until: claim.until });
          }
          break;
        }

        const range = { fromDate: claim.from_date, toDate: claim.to_date };
        let report: Parameters<typeof completeSerialBackfillInCrm>[0];
        try {
          const result = await syncSalesVouchersForSerialBackfill({
            companyName: company.name,
            companyGuid: company.guid,
            ...range,
          });
          report = { companyName: company.name, companyGuid: company.guid, ...range, ok: true, ...result };
          console.log(`[SERIAL BACKFILL] ${company.name} ${range.fromDate}-${range.toDate}:`, result);
        } catch (error: any) {
          report = {
            companyName: company.name,
            companyGuid: company.guid,
            ...range,
            ok: false,
            error: errorText(error),
          };
          console.warn(`[SERIAL BACKFILL] ${company.name} ${range.fromDate}-${range.toDate} failed:`, report.error);
        }

        try {
          const saved = await completeSerialBackfillInCrm(report);
          summary.push({ company: company.name, ...range, ok: report.ok, status: saved?.status || null });
          if (!report.ok || saved?.status !== "running") break;
        } catch (error: any) {
          // The CRM hands out the same month again next time.
          console.warn(`[SERIAL BACKFILL] ${company.name}: could not save progress:`, errorText(error));
          break;
        }
      }
      if (Date.now() >= deadline) break;
    }
  } catch (error: any) {
    console.warn("[SERIAL BACKFILL] Stopped:", errorText(error));
  } finally {
    active = false;
  }
  return summary;
}
