// Text typed under an item in a Tally invoice (BASICUSERDESCRIPTION). Users type the
// serial numbers there, one per line; the CRM reads them into its RMA serial register.
//
// Some Tally versions leave these lines out of the normal voucher reply. Then one small
// extra request asks only for them and the result is merged into the voucher XML.
// "Not known" is always kept apart from "no text", so the CRM never drops serials
// because a request failed.

const DESCRIPTION_TAG = /<BASICUSERDESCRIPTION(?:\.LIST)?[\s>/]/i;
const UNKNOWN_TAG = "CRMDESCRIPTIONUNKNOWN";
const MAX_LINES = 5000;
const RETRY_AFTER_MS = 6 * 60 * 60 * 1000;

export function hasItemDescriptions(xml: string) {
  return DESCRIPTION_TAG.test(String(xml || ""));
}

/** False when Tally did not tell us about the text of this voucher. */
export function areDescriptionsKnown(sourceHasDescriptions: boolean, voucherBlock: string) {
  return sourceHasDescriptions && !voucherBlock.includes(`<${UNKNOWN_TAG}/>`);
}

/** A line break typed inside one description line must not glue two serials together. */
export function keepDescriptionLineBreaks(xml: string) {
  return xml.replace(
    /<BASICUSERDESCRIPTION(?:\s[^>]*)?>[\s\S]*?<\/BASICUSERDESCRIPTION>/gi,
    (tag) => tag.replace(/&#(?:0*1[03]|x0*[ad]);/gi, "\n"),
  );
}

function plainText(value: string) {
  return value
    .replace(/<!\[CDATA\[|\]\]>/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x?[0-9a-f]+;/gi, "")
    .replace(/&amp;/g, "&")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/[^\S\n]+/g, " ")
    .trim();
}

export function readItemDescriptionLines(itemBlock: string): string[] {
  const lines: string[] = [];
  const pattern = /<BASICUSERDESCRIPTION(?:\s[^>]*)?>([\s\S]*?)<\/BASICUSERDESCRIPTION>/gi;
  for (const match of itemBlock.matchAll(pattern)) {
    for (const line of plainText(match[1]).split(/\r\n|\r|\n/)) {
      if (line.trim()) lines.push(line.trim());
      if (lines.length >= MAX_LINES) return lines;
    }
  }
  return lines;
}

const readTag = (block: string, tag: string) =>
  plainText(block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i"))?.[1] || "");

const vouchersOf = (xml: string) => xml.match(/<VOUCHER\b[\s\S]*?<\/VOUCHER>/gi) || [];

// Same choice as parseVoucherItems: ALLINVENTORYENTRIES first.
function itemTagOf(voucher: string) {
  return /<ALLINVENTORYENTRIES\.LIST\b/i.test(voucher) ? "ALLINVENTORYENTRIES" : "INVENTORYENTRIES";
}

const itemPattern = (tag: string) => new RegExp(`<${tag}\\.LIST\\b[\\s\\S]*?</${tag}\\.LIST>`, "gi");

const escapeText = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Puts the text from `extraXml` into the matching items of `xml`. A voucher is matched by
 * GUID and must have the same items in the same order; otherwise it is marked unknown.
 */
export function mergeItemDescriptions(xml: string, extraXml: string) {
  const extra = new Map<string, { name: string; lines: string[] }[]>();
  for (const voucher of vouchersOf(extraXml)) {
    const guid = readTag(voucher, "GUID");
    if (!guid) continue;
    const blocks = voucher.match(itemPattern(itemTagOf(voucher))) || [];
    extra.set(
      guid,
      blocks.map((b) => ({ name: readTag(b, "STOCKITEMNAME"), lines: readItemDescriptionLines(b) })),
    );
  }

  return xml.replace(/<VOUCHER\b[\s\S]*?<\/VOUCHER>/gi, (voucher) => {
    const pattern = itemPattern(itemTagOf(voucher));
    const items = voucher.match(pattern) || [];
    const found = extra.get(readTag(voucher, "GUID"));
    const matches =
      !items.length ||
      (found &&
        found.length === items.length &&
        items.every((b, i) => found[i].name.toLowerCase() === readTag(b, "STOCKITEMNAME").toLowerCase()));
    if (!matches) return voucher.replace(/<\/VOUCHER>$/i, (end) => `<${UNKNOWN_TAG}/>${end}`);

    let index = 0;
    return voucher.replace(pattern, (item) => {
      const lines = found![index++].lines
        .map((l) => `<BASICUSERDESCRIPTION>${escapeText(l)}</BASICUSERDESCRIPTION>`)
        .join("");
      return item.replace(
        /<\/(?:ALL)?INVENTORYENTRIES\.LIST>$/i,
        (end) => `<BASICUSERDESCRIPTION.LIST>${lines}</BASICUSERDESCRIPTION.LIST>${end}`,
      );
    });
  });
}

// Added after the reply when Tally is known to send the text but this reply has none.
const NO_TEXT_MARKER = "<BASICUSERDESCRIPTION.LIST></BASICUSERDESCRIPTION.LIST>";

/** Remembers per company what its Tally supports, so the extra request is rarely needed. */
export function createDescriptionLoader(now: () => number = Date.now) {
  const inNormalReply = new Set<string>();
  const misses = new Map<string, { count: number; since: number }>();

  return async function withDescriptions(
    xml: string,
    company: string,
    requestExtra: () => Promise<string>,
  ): Promise<string> {
    if (hasItemDescriptions(xml)) {
      inNormalReply.add(company);
      return xml;
    }
    if (!/<STOCKITEMNAME\b/i.test(xml)) return xml;
    if (inNormalReply.has(company)) return xml + NO_TEXT_MARKER;

    const miss = misses.get(company);
    if (miss && miss.count >= 3 && now() - miss.since < RETRY_AFTER_MS) return xml;

    try {
      const extra = await requestExtra();
      if (hasItemDescriptions(extra)) {
        misses.delete(company);
        return mergeItemDescriptions(xml, extra);
      }
      console.warn(`[SERIALS] No item description lines in Tally's reply for ${company}`);
    } catch (error: any) {
      console.warn(`[SERIALS] Item descriptions skipped for ${company}:`, error?.message || error);
    }
    const count = miss && miss.count < 3 ? miss.count + 1 : 1;
    misses.set(company, { count, since: now() });
    return xml;
  };
}
