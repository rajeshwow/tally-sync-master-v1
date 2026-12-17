import "dotenv/config";
import fs from "fs";
import path from "path";
import { parseSalesOrders } from "./mapper";
import { fetchSalesOrdersXml } from "./tally.client";

// READ-ONLY check, run by hand on the Tally machine. It shows whether the agent gets the
// serial numbers typed under the items. Nothing is sent to the CRM or changed in Tally.
//
//   node dist/probe-serial-lines.js "<company>" YYYYMMDD [YYYYMMDD]

async function main() {
  const [company, fromDate, toDate = fromDate] = process.argv.slice(2);
  if (!company || !/^\d{8}$/.test(fromDate || "") || !/^\d{8}$/.test(toDate || "")) {
    throw new Error('Usage: probe-serial-lines "<company>" YYYYMMDD [YYYYMMDD]');
  }
  const xml = await fetchSalesOrdersXml(company, { fromDate, toDate });
  const folder = path.resolve(process.cwd(), "logs", "probe-serial-lines");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "reply.xml"), xml, "utf8");

  let known = 0;
  let withText = 0;
  const vouchers: any[] = parseSalesOrders(xml);
  for (const voucher of vouchers) {
    for (const item of voucher.items) {
      if (Array.isArray(item.descriptionLines)) known++;
      if (!item.descriptionLines?.length) continue;
      withText++;
      console.log(`${voucher.voucherNumber} | ${item.stockItemName} | qty ${item.quantity}`);
      for (const line of item.descriptionLines) console.log(`    ${line}`);
    }
  }
  console.log(`\nInvoices: ${vouchers.length} | items read: ${known} | items with text: ${withText}`);
  console.log(
    withText
      ? "RESULT: OK - the agent gets the serial lines."
      : "RESULT: NO TEXT - pick a date with an invoice that has serials. If it still shows none, send logs/probe-serial-lines/reply.xml to the developer.",
  );
}

main().catch((error) => {
  console.error(error?.message || error);
  process.exit(1);
});
