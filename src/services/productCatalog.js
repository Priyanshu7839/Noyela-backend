import { getPool } from "../db/pool.js";
import { logFallback } from "../utils/fallbacks.js";
import { logger } from "../utils/logger.js";
import { activeIngredient, isMedicine } from "./medicines.js";
import { lookUpProduct } from "./productLookup.js";
import { matchProduct, recommendProducts } from "./productRecommender.js";
import { buildRoutine } from "./routineBuilder.js";

const LOOKUP_WAIT_MS = 1_500; // the user is waiting; what arrives later is still told to her
const REFRESH_MS = 60 * 60 * 1000;
let products = [];
let loadedAt = 0;
let loading = null;

// Keeps the product library in memory; refreshed hourly in the background.
export function loadProducts() {
  loading ??= getPool().query("SELECT sku, market, name, category, price_minor, product_url, image_url, review, concerns, recommendable FROM products")
    .then(({ rows }) => { products = rows; loadedAt = Date.now(); })
    .catch((error) => logger.error("Product library could not be loaded", { error: error.message }))
    .finally(() => { loading = null; });
  return loading;
}

// Runs the product tools. Returns null for any other tool.
export function runProductTool(name, rawArguments, record) {
  if (name === "recommend_products") return runRecommendTool(rawArguments, record);
  if (name === "create_routine") return runRoutineTool(rawArguments, record);
  if (name === "note_product") return runNoteTool(rawArguments, record);
  return null;
}

const nameWords = (text) => String(text).toLowerCase().normalize("NFKD").match(/[a-z0-9]+/g) ?? [];

const known = (record) => [...(record?.current.values() ?? []), ...(record?.memory?.inUse ?? []), ...(record?.memory?.planned ?? [])];

// "Arata shampoo" is the "Arata Balance Moisturising Shampoo" she already knows about.
function findKnown(record, name) {
  const mine = known(record);
  const active = activeIngredient(name);
  const wanted = nameWords(name);
  return mine.find((item) => item.name.toLowerCase() === name.toLowerCase())
    ?? (active ? mine.find((item) => activeIngredient(item.name) === active) : undefined)
    ?? (wanted.length < 2 ? undefined : mine.find((item) => { const have = new Set(nameWords(item.name)); return wanted.every((word) => have.has(word)); }));
}

// "Mild shampoo" or "sabun" names no product that could be looked up.
const GENERIC = new Set("a an the my some any just only basic simple mild gentle normal regular ordinary plain daily cheap local herbal natural homemade home medicated anti dandruff hair face facial skin body scalp lip lips eye under hand bar liquid soap sabun shampoo conditioner cleanser wash facewash face-wash scrub cream moisturiser moisturizer lotion sunscreen sunblock spf serum toner mask oil coconut almond castor mustard olive argan gel wax balm powder water rose aloe vera multani mitti besan haldi turmeric curd honey lemon sheet pack spray mist nothing none no of for and with product".split(" "));
const isGeneric = (name) => nameWords(name).every((word) => GENERIC.has(word) || /^\d+$/.test(word));

// Finds out what each product is, unless it is in our own list or already known. Waits a few seconds at most.
async function describeCurrent(args, record) {
  const market = args.market === "US" ? "US" : "IN";
  if (record) record.market = market;
  const current = (Array.isArray(args.current_products) ? args.current_products : []).filter((item) => item?.name).slice(0, 6);
  await Promise.race([
    Promise.all(current.map(async (item) => {
      const before = findKnown(record, item.name);
      if (before) Object.assign(item, { name: before.name, details: before.details ?? null, sku: before.sku ?? null, image: before.image ?? null });
      if (item.details || isGeneric(item.name) || isMedicine(item.name) || matchProduct(products, market, item.name)) return;
      const details = await lookUpProduct(item.name, market);
      if (!details) return;
      item.details = details;
      record?.addDetails(item.name, details); // also when it arrives after she has answered
    })),
    new Promise((resolve) => { setTimeout(resolve, LOOKUP_WAIT_MS); }),
  ]);
  args.current_products = current.map((item) => ({ ...item }));
}

const inLanguage = (record) => (record?.language && record.language !== "English" ? ` Answer in ${record.language}, speaking of yourself as a woman.` : "");

async function runRoutineTool(rawArguments, record) {
  if (products.length === 0) await loadProducts();
  let args = {};
  try { args = JSON.parse(rawArguments || "{}"); } catch { /* defaults below still make a routine */ }
  await describeCurrent(args, record);
  const declined = (record?.memory?.suggestions ?? []).filter((item) => item.decision === "keep").map((item) => item.sku);
  const routine = buildRoutine(products, args, { exclude: declined });
  if (routine.toBuy.length === 0 && routine.steps.length === 0) {
    return { status: "unavailable", message: "Describe a simple routine by type of product, without naming any. Do not say it is in the app." };
  }
  record?.addRoutine(routine);
  const symbol = routine.currency === "USD" ? "$" : "₹";
  return {
    status: "ok",
    routine: routine.steps.map((step) => ({ when: step.period, type: step.category, name: step.name, ...(step.owned ? { already_theirs: true } : { price: `${symbol}${Math.round(step.price)}`, price_level: step.level }) })),
    total_to_buy: `${symbol}${Math.round(routine.total)}`,
    message: `The routine is now in their app under My Plan. In at most four short sentences say what is for the morning and what is for the night by short names, keep what they already own, and give the total. Say to add one new product at a time. Call a product luxury or premium only if its price_level says so. Do not add products of your own.${inLanguage(record)}`,
  };
}

function runNoteTool(rawArguments, record) {
  let args = {};
  try { args = JSON.parse(rawArguments || "{}"); } catch { /* handled as a missing name */ }
  if (!args.name) return { status: "not_saved", message: "Carry on with the conversation." };
  const name = String(args.name).slice(0, 200);
  // Prefer the record it already has, in this conversation or remembered, so news lands on the same product.
  const found = findKnown(record, name);
  const match = found ? null : matchProduct(products, "IN", name) ?? matchProduct(products, "US", name);
  const market = record?.market ?? "IN";
  if (!found?.details && !match && !found?.sku && !isMedicine(name)) {
    void lookUpProduct(found?.name ?? name, market).then((details) => details && record?.addDetails(found?.name ?? name, details));
  }
  record?.noteProduct({
    name: found?.name ?? name, category: args.category ?? found?.category ?? match?.category ?? null, sku: found?.sku ?? match?.sku ?? null,
    feedback: args.feedback ? String(args.feedback).slice(0, 200) : null, image: found?.image ?? match?.image_url ?? null,
  }, args.stopped === true);
  const active = args.stopped === true ? activeIngredient(name) : null;
  if (active) { // the same medicine saved earlier under another name has stopped too
    for (const item of known(record)) if (item.name !== (found?.name ?? name) && activeIngredient(item.name) === active) record.noteProduct({ ...item }, true);
  }
  return { status: "saved", message: "Do not mention saving. Answer what the user just said." };
}

// Runs the recommend_products tool. Returns what the model is told and records what was used and suggested.
async function runRecommendTool(rawArguments, record) {
  if (products.length === 0) await loadProducts();
  else if (Date.now() - loadedAt > REFRESH_MS) void loadProducts();
  let args = {};
  try { args = JSON.parse(rawArguments || "{}"); } catch { /* defaults below still give a useful answer */ }
  const memory = record?.memory;
  await describeCurrent(args, record);
  const exclude = [...(memory?.inUse ?? []), ...(memory?.suggestions ?? []).filter((item) => item.decision === "keep")].map((item) => item.sku);
  const result = recommendProducts(products, args, { exclude });
  record?.addProducts(result);
  if (result.recommended.length === 0) {
    logFallback("no product could be recommended", {
      trigger: "The product library is empty or could not be loaded from the database.",
      action: "Tell the model to suggest a type of product and its key ingredient without naming a brand.",
      userHears: "Noyela suggests what kind of product to look for.",
    });
    return { status: "unavailable", message: "Suggest the type of product and key ingredient to look for. Do not name any brand or product." };
  }
  const symbol = result.market === "US" ? "$" : "₹";
  return {
    status: "ok",
    already_using: result.using.map((item) => ({
      name: item.details?.name ?? item.name, made_for: item.details?.made_for, key_ingredients: item.details?.key_ingredients, ...(isMedicine(item) ? { medicine: true } : {}),
    })),
    products: result.recommended.map((item) => ({ name: item.name, type: item.category, price: `${symbol}${Math.round(item.price)}`, price_level: item.level, picked_for: item.for.join(", "), ...(item.shares.length ? { in_common: item.shares.join(", ") } : {}), ...(item.replaces ? { similar_to: item.replaces.name } : {}) })),
    message: "Recommend these by a short spoken name (brand and product, no pack size), with one reason each. You know only what the name and type say. picked_for is why it was chosen, not what the product is made for. Never claim anything else about ingredients, what it is free from, or results. Start with the one that has similar_to, if any: say something true and kind about what they use now, then offer this as the one to try next. in_common is what both share. Recommend no other products. Call one luxury or premium only if its price_level says so. The first time in a conversation, end by saying it is waiting in their Noyela app."
      + inLanguage(record),
  };
}
