// Loads the Noyela product library into Postgres. Safe to rerun with a newer export.
//   node scripts/importProducts.js <Noyela-Products.csv> <Noyela.sqlite> [--dry-run]
// The CSV holds the products; the SQLite file holds which concern each product is linked to.
import "dotenv/config";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import pg from "pg";

const NOT_FOR_SALE = new Set(["Rx reference", "Equipment", "Scale", "Bottle"]);
const MEDICINE = /minoxidil|finasteride|tretinoin|adapalene|hydroquinone|clobetasol|mometasone|clindamycin|ketoconazole|tablet|\bcapsules\b|gumm(?:y|ies)|supplement|nutraceutical|injection|\b\d+ tab\b/i;
const NOT_A_NORMAL_PACK = /\bfree\b\s*$|-\s*free\b|\bsample|\bmini\b|travel|trial|tester|\bcombo\b|pack of|\(pack|\bkit\b|gift|upsell|b\dg\d|clearance|special offer|season sale|\boffer\b|\bbaby\b|\bkids?\b|\bbundle\b|\bduo\b|\btrio\b|\| AF\b/i;
const MIN_SIZE = { Cleanser: 45, Shampoo: 100, Conditioner: 75, Moisturiser: 25, Sunscreen: 25, Toner: 45, Serum: 10, "Hair care": 25 };

export function parseCsv(text) {
  const rows = [[""]];
  let quoted = false;
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i += 1) {
    const char = text[i];
    const row = rows.at(-1);
    if (quoted) {
      if (char !== '"') row[row.length - 1] += char;
      else if (text[i + 1] === '"') { row[row.length - 1] += '"'; i += 1; } else quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === ",") row.push("");
    else if (char === "\n") rows.push([""]);
    else if (char !== "\r") row[row.length - 1] += char;
  }
  const [header, ...data] = rows.filter((row) => row.length > 1);
  return data.map((row) => Object.fromEntries(header.map((name, i) => [name, row[i] ?? ""])));
}

export function isRecommendable({ name, category, review }) {
  if (NOT_FOR_SALE.has(category) || review.startsWith("Rx") || review === "Out of stock" || MEDICINE.test(name) || NOT_A_NORMAL_PACK.test(name)) return false;
  const sizes = [...name.matchAll(/(\d+(?:\.\d+)?)\s*(?:ml|gms?|g)\b/gi)].map((match) => Number(match[1]));
  return sizes.length === 0 || Math.max(...sizes) >= (MIN_SIZE[category] ?? 0);
}

export function readLibrary(csvPath, sqlitePath) {
  const library = new DatabaseSync(sqlitePath, { readOnly: true });
  const concerns = new Map();
  for (const { sku, issue } of library.prepare("SELECT DISTINCT l.sku, r.issue FROM rule_listing l JOIN care_rule r USING (code) ORDER BY 1, 2").all()) {
    concerns.set(sku, [...(concerns.get(sku) ?? []), issue]);
  }
  library.close();
  return parseCsv(readFileSync(csvPath, "utf8")).map((row) => {
    const product = row.sku ? {
      // Export format since v17. price_minor is the pack price that the library's own price tiers use.
      sku: row.sku, market: row.market, name: row.title.trim(), category: row.kind,
      price_minor: Number(row.price_minor), high_minor: row.high ? Number(row.high) : null,
      product_url: row.source_url, image_url: row.source_image || null, local_photo: row.photo || null,
      image_sha256: row.sha256 || null, observed_on: row.observed_on,
      review: row.kind === "Rx reference" || row.source_regime === "prescription" ? "Rx" : row.stock === "OutOfStock" ? "Out of stock" : concerns.has(row.sku) ? "Existing" : "Pending",
      concerns: concerns.get(row.sku) ?? [],
    } : {
      sku: row.SKU, market: row.Market, name: row.Product.trim(), category: row.Category,
      price_minor: Number(row["Price minor units"]), high_minor: row["High minor units"] ? Number(row["High minor units"]) : null,
      product_url: row["Product URL"], image_url: row["Image URL"] || null, local_photo: row["Local photo"] || null,
      image_sha256: row["Image SHA256"] || null, observed_on: row.Observed, review: row.Review,
      concerns: concerns.get(row.SKU) ?? [],
    };
    return { ...product, recommendable: isRecommendable(product) };
  });
}

async function main() {
  const [csvPath, sqlitePath] = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
  if (!csvPath || !sqlitePath) throw new Error("Usage: node scripts/importProducts.js <products.csv> <library.sqlite> [--dry-run]");
  const products = readLibrary(csvPath, sqlitePath);
  const bad = products.filter((p) => !p.sku || !p.name || !["IN", "US"].includes(p.market) || !(p.price_minor > 0));
  if (products.length === 0 || bad.length > 0) throw new Error(`${products.length} products read, ${bad.length} invalid. Nothing imported.`);
  console.log(`${products.length} products, ${products.filter((p) => p.recommendable).length} recommendable, ${products.filter((p) => p.concerns.length).length} linked to a concern`);
  if (process.argv.includes("--dry-run")) return;
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL_UNPOOLED });
  await client.connect();
  try {
    await client.query("BEGIN");
    for (let i = 0; i < products.length; i += 1000) {
      await client.query(
        `INSERT INTO products (sku, market, name, category, price_minor, high_minor, product_url, image_url, local_photo, image_sha256, observed_on, review, concerns, recommendable)
         SELECT sku, market, name, category, price_minor, high_minor, product_url, image_url, local_photo, image_sha256, observed_on, review,
           ARRAY(SELECT jsonb_array_elements_text(concerns)), recommendable
         FROM jsonb_to_recordset($1::jsonb) AS p(sku text, market text, name text, category text, price_minor int, high_minor int, product_url text,
           image_url text, local_photo text, image_sha256 text, observed_on date, review text, concerns jsonb, recommendable boolean)
         ON CONFLICT (sku) DO UPDATE SET market = EXCLUDED.market, name = EXCLUDED.name, category = EXCLUDED.category, price_minor = EXCLUDED.price_minor,
           high_minor = EXCLUDED.high_minor, product_url = EXCLUDED.product_url, image_url = EXCLUDED.image_url, local_photo = EXCLUDED.local_photo,
           image_sha256 = EXCLUDED.image_sha256, observed_on = EXCLUDED.observed_on, review = EXCLUDED.review, concerns = EXCLUDED.concerns,
           recommendable = EXCLUDED.recommendable, updated_at = NOW()`,
        [JSON.stringify(products.slice(i, i + 1000))],
      );
    }
    // Products missing from a newer export stay for old conversations but are no longer suggested.
    const { rowCount } = await client.query("UPDATE products SET recommendable = FALSE WHERE recommendable AND NOT (sku = ANY($1))", [products.map((p) => p.sku)]);
    await client.query("COMMIT");
    console.log(`Imported. ${rowCount} older products are no longer suggested.`);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
