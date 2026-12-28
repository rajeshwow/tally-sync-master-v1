// Catch-up for companies that stayed closed longer than DAILY_SYNC_LOOKBACK_DAYS.
//
// The CRM keeps, per company, the date up to which its vouchers were synced without a gap.
// The daily sync starts each company from that date minus the look-back days (never later
// than the normal start) and moves the date forward after every finished month, so an
// interrupted catch-up continues where it stopped.

import {
  advanceSyncCoverageInCrm,
  getSyncCoverageFromCrm,
  type SyncCoverageRow,
} from "./crm.client";

type Company = { name: string; guid?: string | null };

const key = (value?: string | null) =>
  String(value || "").trim().toLowerCase().replace(/\s+/g, " ");

/** YYYY-MM-DD minus days -> YYYYMMDD, or null when it is not a date. */
export function subtractIsoDays(isoDay: string, days: number) {
  const date = new Date(`${isoDay}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10).replace(/-/g, "");
}

/** Options for runHistoricalTransactionsSync; empty when the CRM can not tell (normal look-back). */
export async function loadSyncCoverage(lookbackDays: number, normalFromDate: string) {
  let rows: SyncCoverageRow[];
  try {
    rows = await getSyncCoverageFromCrm();
  } catch (error: any) {
    console.warn("[SYNC COVERAGE] Not available; using the normal look-back", {
      reason: error?.response?.status || error?.message || "unknown",
    });
    return {};
  }

  return {
    getCompanyFromDate(company: Company) {
      const row =
        rows.find((r) => company.guid && key(r.company_guid) === key(company.guid)) ||
        rows.find((r) => key(r.company_name) === key(company.name));
      const start = row ? subtractIsoDays(row.covered_until, lookbackDays) : null;
      if (!start || start >= normalFromDate) return null;

      console.log(`[SYNC COVERAGE] ${company.name}: catching up from ${start}`, {
        syncedUntil: row?.covered_until,
      });
      return start;
    },

    async onCompanyCovered(input: { company: Company; fromDate: string; toDate: string }) {
      try {
        await advanceSyncCoverageInCrm({
          companyName: input.company.name,
          companyGuid: input.company.guid,
          fromDate: input.fromDate,
          toDate: input.toDate,
        });
      } catch (error: any) {
        // The next sync reads the same days again.
        console.warn(`[SYNC COVERAGE] ${input.company.name}: could not save progress`, {
          reason: error?.response?.status || error?.message || "unknown",
        });
      }
    },
  };
}
