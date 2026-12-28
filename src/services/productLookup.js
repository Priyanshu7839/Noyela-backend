import OpenAI from "openai";

import { config } from "../config/env.js";
import { getPool } from "../db/pool.js";
import { logger } from "../utils/logger.js";

const MODEL = "gpt-5.4-nano";
const SEARCH_TIMEOUT_MS = 25_000;
const openai = new OpenAI({ apiKey: config.openaiApiKey });
const known = new Map(); // key -> promise of a result, or of null when nothing was found

const text = { type: "string" };
const list = { type: "array", items: text };
const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["found", "name", "category", "key_ingredients", "made_for", "is_medicine"],
  properties: {
    found: { type: "boolean" },
    name: text,
    category: { type: "string", enum: ["Cleanser", "Moisturiser", "Serum", "Sunscreen", "Toner", "Eye care", "Lip care", "Mask", "Exfoliant", "Shampoo", "Conditioner", "Hair care", "Oil", "Other"] },
    key_ingredients: list,
    made_for: list,
    is_medicine: { type: "boolean" },
  },
};

async function search(name, market) {
  const response = await openai.responses.create({
    model: MODEL,
    reasoning: { effort: "none" },
    tools: [{ type: "web_search", search_context_size: "low", user_location: { type: "approximate", country: market } }],
    tool_choice: "required",
    input: `Identify this skincare, haircare or grooming product, sold in ${market === "US" ? "the United States" : "India"}: "${name}". The name comes from speech recognition and may be slightly wrong. Search once. Give its real name, type, up to five key ingredients and up to three things it is made for. Be brief. If the name fits several products, such as a brand with only "cream" or "sunscreen", do not pick one: keep the name as given and list only what they have in common, or leave the lists empty. Set found to false if you are not reasonably sure which product it is.`,
    text: { format: { type: "json_schema", name: "product", schema: SCHEMA, strict: true } },
  }, { timeout: SEARCH_TIMEOUT_MS, maxRetries: 0 });
  const result = JSON.parse(response.output_text);
  return result.found ? result : null;
}

async function find(key, name, market) {
  const saved = await getPool().query("SELECT result FROM product_lookups WHERE key = $1", [key]);
  if (saved.rowCount > 0) return saved.rows[0].result;
  const result = await search(name, market);
  if (result) await getPool().query("INSERT INTO product_lookups (key, result) VALUES ($1, $2) ON CONFLICT DO NOTHING", [key, JSON.stringify(result)]);
  return result;
}

// Finds out on the web what a product is. Only the product name leaves the backend. Never rejects.
export function lookUpProduct(name, market) {
  const key = `${market}:${name.toLowerCase().replace(/\s+/g, " ").trim()}`;
  if (!known.has(key)) {
    known.set(key, find(key, name, market).catch((error) => {
      logger.warn("Product lookup failed", { error: error.message });
      known.delete(key); // try again the next time it comes up
      return null;
    }));
  }
  return known.get(key);
}
