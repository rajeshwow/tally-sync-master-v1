import { fetchVoucherTypesXml } from "./tally.client";

// Resolves each voucher type name to its predefined Tally base type by walking
// the Voucher Type master's Parent chain, e.g.
//   "Sales Return GST" -> "Credit Note",  "GST Sales" -> "Sales".
// Sent to the CRM as `voucherBaseType` on sales-push records so credit notes
// are recognised for any client, whatever the custom voucher type is named.
//
// Strictly best-effort: any failure returns an empty map and records go out
// exactly as before (the CRM then falls back to the voucher type name).

const CACHE_TTL_MS = 30 * 60 * 1000;
const cache = new Map<string, { at: number; map: Map<string, string> }>();

// Predefined Tally voucher types the chain should stop at.
const PREDEFINED = new Set([
  "sales",
  "credit note",
  "debit note",
  "purchase",
  "receipt",
  "payment",
  "journal",
  "contra",
  "sales order",
  "purchase order",
  "delivery note",
  "receipt note",
  "rejections in",
  "rejections out",
  "stock journal",
  "physical stock",
  "memorandum",
  "reversing journal",
  "material in",
  "material out",
  "job work in order",
  "job work out order",
  "attendance",
  "payroll",
]);

function norm(value: string | null | undefined) {
  return String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function readTag(block: string, tag: string) {
  const match = block.match(
    new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"),
  );
  return match ? match[1].replace(/<[^>]+>/g, "").trim() : "";
}

export function parseVoucherTypeParents(xml: string) {
  const parents = new Map<string, string>();
  const blocks =
    String(xml || "").match(/<VOUCHERTYPE\b[\s\S]*?<\/VOUCHERTYPE>/gi) || [];

  for (const block of blocks) {
    const nameAttr = block.match(/<VOUCHERTYPE\b[^>]*\bNAME="([^"]*)"/i)?.[1];
    const name = norm(nameAttr || readTag(block, "NAME"));
    if (!name) continue;
    parents.set(name, norm(readTag(block, "PARENT")));
  }

  return parents;
}

export function resolveBaseType(
  voucherTypeName: string | null | undefined,
  parents: Map<string, string>,
): string | null {
  let current = norm(voucherTypeName);
  if (!current) return null;

  for (let depth = 0; depth < 12; depth += 1) {
    if (PREDEFINED.has(current)) return current;
    const parent = parents.get(current);
    if (!parent || parent === current) break;
    current = parent;
  }

  return PREDEFINED.has(current) ? current : null;
}

async function loadParents(companyName: string) {
  const key = norm(companyName);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.map;

  try {
    const xml = await fetchVoucherTypesXml(companyName);
    const map = parseVoucherTypeParents(String(xml || ""));
    cache.set(key, { at: Date.now(), map });
    return map;
  } catch (error: any) {
    console.warn(
      `[VOUCHER_TYPES] Could not read voucher types for ${companyName}: ${error?.message || error}`,
    );
    return new Map<string, string>();
  }
}

/** Adds voucherBaseType ("Sales" / "Credit Note") to sales-push records. */
export async function attachVoucherBaseTypes<T extends Record<string, any>>(
  records: T[],
  companyName: string,
): Promise<T[]> {
  if (!records.length) return records;

  const parents = await loadParents(companyName);
  if (!parents.size) return records;

  return records.map((record) => {
    const base = resolveBaseType(
      record.voucherType || record.voucherTypeName || record.voucher_type_name,
      parents,
    );
    if (!base) return record;
    const label = base.replace(/\b\w/g, (c) => c.toUpperCase());
    return { ...record, voucherBaseType: label, voucher_base_type: label };
  });
}
