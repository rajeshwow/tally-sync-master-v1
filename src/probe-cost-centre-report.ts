import "dotenv/config";
import fs from "fs";
import path from "path";
import { postToTally } from "./tally.client";

// READ-ONLY test, run by hand on the Tally machine. It finds out whether Tally
// will hand over "Bills Receivable of Cost Centre : X" through its XML port.
// Nothing is sent to the CRM and nothing is changed in Tally.
//
//   node dist/probe-cost-centre-report.js "<company>" "<cost centre>" [YYYYMMDD]
//
// Compare the printed totals with the same report opened in Tally for the same
// date. Every reply is saved in logs/probe-cost-centre/.

const [company, costCentre, asOfArg] = process.argv.slice(2);

const escapeXml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const today = new Date();
const pad = (n: number) => String(n).padStart(2, "0");
const asOf =
  asOfArg || `${today.getFullYear()}${pad(today.getMonth() + 1)}${pad(today.getDate())}`;
const year = Number(asOf.slice(0, 4)) - (Number(asOf.slice(4, 6)) < 4 ? 1 : 0);

// Guesses: the report and variable names are not documented for this Tally.
const COST_CENTRE_VARIABLES = [
  "SVCostCentre",
  "SVCostCentreName",
  "CostCentreName",
  "SVCurrentCostCentre",
];
const COST_CENTRE_REPORTS = [
  "Cost Centre Bills Receivable",
  "Bills Receivable of Cost Centre",
  "Cost Centre Outstandings",
  "Cost Centre Bills",
];

function request(report: string, variables: string[]) {
  const name = escapeXml(costCentre);
  return `<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>${escapeXml(report)}</ID></HEADER><BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT><SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY><SVFROMDATE TYPE="Date">${year}0401</SVFROMDATE><SVTODATE TYPE="Date">${asOf}</SVTODATE><SVCURRENTDATE TYPE="Date">${asOf}</SVCURRENTDATE><EXPLODEFLAG>Yes</EXPLODEFLAG>${variables
    .map((variable) => `<${variable}>${name}</${variable}>`)
    .join("")}</STATICVARIABLES></DESC></BODY></ENVELOPE>`;
}

/** Counts bills and shows which sign Tally uses for normal bills vs credits. */
function summarize(xml: string) {
  const amounts = [...xml.matchAll(/<BILLCL\b[^>]*>([^<]*)<\/BILLCL>/gi)].map((m) =>
    Number(m[1].replace(/[^\d.-]/g, "")),
  );
  const side = (list: number[]) => ({
    bills: list.length,
    total: Math.round(list.reduce((sum, n) => sum + n, 0) * 100) / 100,
  });
  return {
    bills: amounts.length,
    negative: side(amounts.filter((n) => n < 0)),
    positive: side(amounts.filter((n) => n > 0)),
  };
}

async function main() {
  if (!company || !costCentre) {
    throw new Error('Usage: probe-cost-centre-report "<company>" "<cost centre>" [YYYYMMDD]');
  }
  const folder = path.resolve(process.cwd(), "logs", "probe-cost-centre");
  fs.mkdirSync(folder, { recursive: true });

  const attempts = [
    { label: "whole-company", report: "Bills Receivable", variables: [] as string[] },
    ...COST_CENTRE_VARIABLES.map((variable) => ({
      label: `variable-${variable}`,
      report: "Bills Receivable",
      variables: [variable],
    })),
    ...COST_CENTRE_REPORTS.map((report) => ({
      label: `report-${report.replace(/\s+/g, "-")}`,
      report,
      variables: COST_CENTRE_VARIABLES,
    })),
  ];

  let baseline = "";
  for (const attempt of attempts) {
    try {
      const xml = await postToTally(request(attempt.report, attempt.variables));
      fs.writeFileSync(path.join(folder, `${attempt.label}.xml`), xml, "utf8");
      const summary = summarize(xml);
      const signature = JSON.stringify(summary);
      if (!baseline) baseline = signature;
      const verdict =
        attempt.label === "whole-company"
          ? "baseline"
          : !summary.bills
            ? "no bills returned"
            : signature === baseline
              ? "same as whole company (cost centre ignored)"
              : "DIFFERENT - compare this total with Tally";
      console.log(attempt.label, signature, "->", verdict);
    } catch (error: any) {
      console.log(attempt.label, "-> failed:", error?.message || error);
    }
  }
  console.log(`Replies saved in ${folder}`);
}

main().catch((error) => {
  console.error(error?.message || error);
  process.exit(1);
});
