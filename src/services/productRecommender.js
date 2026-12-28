// Picks products for a concern. Pure functions over an in-memory product list, so a reply never waits for the database.
import { isMedicine } from "./medicines.js";

const HAIR = ["Shampoo", "Conditioner", "Hair care"];
const CONCERNS = {
  Acne: { kinds: ["Cleanser", "Serum", "Moisturiser", "Patch"], words: /acne|salicylic|anti.?blemish/i },
  "Acne scars": { kinds: ["Serum", "Moisturiser", "Gel", "Sunscreen"], words: /scar|acne mark|post.?acne|blemish/i },
  Pigmentation: { kinds: ["Serum", "Sunscreen", "Moisturiser"], words: /pigment|dark spot|melasma|kojic|tranexamic|alpha arbutin|\btan\b|de-?tan/i },
  "Dark circles": { kinds: ["Eye care"], words: /dark circle|under.?eye|caffeine/i },
  Dryness: { kinds: ["Moisturiser", "Cleanser"], words: /\bdry\b|ceramide|barrier/i },
  Hydration: { kinds: ["Moisturiser", "Serum", "Cleanser"], words: /hydrat|hyaluronic/i },
  Oiliness: { kinds: ["Cleanser", "Moisturiser", "Sunscreen"], words: /oily|oil.?(free|control)|matt/i },
  Pores: { kinds: ["Serum", "Cleanser", "Toner"], words: /pore/i },
  Sensitivity: { kinds: ["Moisturiser", "Cleanser", "Sunscreen"], words: /sensitive|calming|soothing|cica|centella/i },
  "Fine lines": { kinds: ["Serum", "Moisturiser", "Sunscreen"], words: /fine line|wrinkle|retinol|peptide|anti.?age?ing/i },
  Glow: { kinds: ["Serum", "Moisturiser", "Sunscreen"], words: /glow|bright|radian|vitamin c/i },
  "Sun protection": { kinds: ["Sunscreen"], words: /spf ?[3-9]\d|sunscreen/i },
  "Lip care": { kinds: ["Lip care"], words: /lip/i },
  "Hair loss": { kinds: ["Hair care", "Shampoo", "Conditioner"], words: /hair ?-?(fall|loss|growth|regrow|thinning)|thinning|redensyl|rosemary|anagain/i },
  Volume: { kinds: ["Shampoo", "Conditioner", "Hair care"], words: /volum|thicken/i },
  "Dry hair": { kinds: ["Conditioner", "Hair care", "Shampoo"], words: /dry|frizz|argan|moistur|nourish/i },
  Breakage: { kinds: ["Shampoo", "Conditioner", "Hair care"], words: /damage|repair|break|strength|bond/i },
  "Dry scalp": { kinds: ["Shampoo", "Hair care", "Conditioner"], words: /(?=.*(?:hydrat|moistur|sooth|calm|gentle|mild|nourish|aloe|oat))(?=.*(?:scalp|shampoo|hair))/i, avoid: /mask|dandruff|salicylic|clarify|scrub|oil control|exfoliat|clay|charcoal/i },
  "Scalp care": { kinds: ["Shampoo", "Hair care"], words: /scalp|dandruff/i },
};
const CATEGORIES = ["Cleanser", "Moisturiser", "Serum", "Sunscreen", "Toner", "Eye care", "Lip care", "Mask", "Exfoliant", "Patch", "Gel", "Shampoo", "Conditioner", "Hair care", "Oil"];
// Ingredients that product names mention, used to find something similar to what the user has.
const INGREDIENTS = ["niacinamide", "salicylic", "hyaluronic", "vitamin c", "vitamin e", "retinol", "retinal", "ceramide", "aloe", "kojic", "glycolic", "lactic", "azelaic", "arbutin", "tranexamic", "peptide", "centella", "cica", "caffeine", "zinc", "oat", "squalane", "panthenol", "urea", "snail", "rice", "green tea", "tea tree", "turmeric", "haldi", "saffron", "rosemary", "biotin", "keratin", "argan", "onion", "coconut", "almond", "shea", "jojoba", "charcoal", "neem", "bond"];
// What a product is for, in words that names and web descriptions share.
const PURPOSES = [/gentle|mild|everyday|daily/, /hydrat|moistur/, /repair|damage/, /hair ?-?fall/, /hair ?-?fall|hair ?loss/, /strength/, /frizz|smooth/, /volum/, /matt|oil.?(?:control|free)|oily/, /bright|glow|radian/, /sooth|calm|sensitive/, /\bspf ?50/, /gel\b/, /foam/, /barrier/];
// Special products that only suit someone who already uses one or has that problem.
const SPECIAL = [/dandruff/, /\bmen\b|\bmen's|for him/, /acne|pimple/, /colou?r|bleach/, /anti.?age?ing|wrinkle/, /tint/, /clarify|scrub|detox/];
const OTHER_USE = /\bbody\b|\bfoot|\bhand\b|\bnail|intimate|deodorant|underarm|makeup|setting (?:spray|mist)|colou?r correct|concealer|foundation/i;
const ON_EYES = /\beye\b/i;
const ON_HAIR = /hair|scalp|shampoo/i;
// A typical price in each market: neither the cheapest nor a luxury pick unless a budget is given.
const TYPICAL = { IN: [25_000, 100_000], US: [1_000, 3_500] };
const PREMIUM = { IN: [100_000, 200_000], US: [5_000, 10_000] }; // premium from the first, luxury from the second, as in the product library
const levelOf = (p) => (p.price_minor >= PREMIUM[p.market][1] ? "luxury" : p.price_minor >= PREMIUM[p.market][0] ? "premium" : p.price_minor < TYPICAL[p.market][0] ? "budget" : "mid");

export const recommendProductsTool = {
  type: "function",
  name: "recommend_products",
  description: "Find products to recommend. Call it every time you are about to recommend or name a product, and whenever the user says which products they use. Do not announce it: never say \"let me think\", \"let me see\", \"let me line up\" or that you will suggest something.",
  parameters: {
    type: "object",
    properties: {
      market: { type: "string", enum: ["IN", "US"], description: "IN by default. US only if the user lives in the US or asks for US products." },
      concerns: { type: "array", items: { type: "string", enum: Object.keys(CONCERNS) }, description: "Up to three concerns the user actually has, empty if they have none, most important first. Hair fall, shedding or thinning is Hair loss. Scalp care is only for dandruff or flakes. An itchy, dry, tight or irritated scalp, for example from minoxidil, is Dry scalp. Sensitivity, Dryness and Hydration are for the face. Pimples are Acne." },
      current_products: {
        type: "array",
        description: "Every product the user said they already use. Empty if none.",
        items: { type: "object", properties: { name: { type: "string", description: "Brand and product as the user said it." }, category: { type: "string", enum: CATEGORIES }, feedback: { type: "string", description: "How they say it works for them, in a few words, such as: looks shiny by lunch." } }, required: ["name", "category"] },
      },
      concern_title: { type: "string", description: "The concern in two to four English words, such as: Midday shine, Cheek dryness, Tightness after washing." },
      user_said: { type: "string", description: "One short sentence with the user's concern in their own words." },
      category: { type: "string", enum: CATEGORIES, description: "Only if the user asks for one type of product. Any serum, oil or mask for hair or scalp is Hair care." },
      price_level: { type: "string", enum: ["budget", "mid", "luxury"], description: "luxury when they want the best, high-end or premium brands; budget when they want cheap; otherwise mid." },
      max_price: { type: "number", description: "Budget per product in rupees or dollars, only if the user gave one." },
    },
    required: ["market", "concerns", "current_products", "concern_title", "user_said"],
  },
};

export const noteProductTool = {
  type: "function",
  name: "note_product",
  description: "Save news about one product the user uses when you are not recommending anything: a product they mention, how it works for them, or that they stopped using it.",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "Brand and product, the same name as before if it came up already." },
      category: { type: "string", enum: CATEGORIES },
      feedback: { type: "string", description: "How it works for them, in a few words." },
      stopped: { type: "boolean", description: "True only if they no longer use it." },
    },
    required: ["name", "category"],
  },
};

const tokens = (text) => new Set(String(text).toLowerCase().normalize("NFKD").replace(/[^a-z0-9%\s]/g, " ").split(/\s+/).filter((word) => word.length > 1));
const brand = (name) => name.toLowerCase().replace(/^the /, "").split(/[\s,]+/)[0];

// The library product a spoken name most likely means, or null when it is not a clear match.
export function matchProduct(products, market, name) {
  const wanted = tokens(name);
  if (wanted.size < 2) return null;
  let best = null;
  for (const product of products) {
    if (product.market !== market) continue;
    const have = tokens(product.name);
    const shared = [...wanted].filter((word) => have.has(word)).length;
    const score = shared / wanted.size + shared / have.size / 10;
    if (shared >= 2 && shared / wanted.size >= 0.75 && (!best || score > best.score)) best = { score, product };
  }
  return best?.product ?? null;
}

export function recommendProducts(products, { market, concerns, current_products: current, category, max_price: maxPrice, concern_title: title, user_said: said, price_level: level = "mid" } = {}, { limit = 3, exclude = [], avoid = null } = {}) {
  market = market === "US" ? "US" : "IN";
  concerns = (Array.isArray(concerns) ? concerns : []).filter((name) => Object.hasOwn(CONCERNS, name)).slice(0, 3);
  const using = (Array.isArray(current) ? current : []).filter((item) => item?.name).map((item) => {
    const match = matchProduct(products, market, item.name);
    return { name: String(item.name).slice(0, 200), category: item.category ?? match?.category ?? null, sku: match?.sku ?? null,
      feedback: item.feedback ? String(item.feedback).slice(0, 200) : null, image: match?.image_url ?? null, details: item.details ?? null };
  });
  // A "serum" for the scalp is filed under Hair care; a face product must never be offered for hair.
  if (category && !HAIR.includes(category) && concerns.every((name) => CONCERNS[name].kinds.every((kind) => HAIR.includes(kind)))) category = undefined;
  const used = new Set([...exclude, ...using.map((item) => item.sku)].filter(Boolean));
  // Something similar to each product they use comes first, even if they are happy with it. Never for a medicine.
  const likes = using.filter((item) => !isMedicine(item) && CATEGORIES.includes(item.category));
  if (concerns.length === 0 && likes.length === 0 && !category) concerns = ["Glow"];
  const describe = (item) => `${item.name} ${item.details?.name ?? ""} ${(item.details?.key_ingredients ?? []).join(" ")} ${(item.details?.made_for ?? []).join(" ")}`.toLowerCase();
  const likeness = (p, suits) => {
    const mine = likes.filter((item) => item.category === p.category).map(describe).join(" ");
    const name = p.name.toLowerCase();
    if (!mine) return { same: [], points: 0 };
    const same = INGREDIENTS.filter((word) => mine.includes(word) && name.includes(word));
    const purposes = PURPOSES.filter((word) => word.test(mine) && word.test(name)).length;
    const unfit = suits.length ? 0 : SPECIAL.filter((word) => word.test(name) && !word.test(mine)).length;
    return { same, points: Math.min(same.length, 2) * 3 + Math.min(purposes, 2) * 2.5 - unfit * 6 };
  };
  const kinds = category ? [category] : [...new Set([
    ...likes.map((item) => item.category),
    ...concerns.flatMap((name) => CONCERNS[name].kinds),
  ])];
  const [low, high] = TYPICAL[market];

  // Dandruff products only for someone who has dandruff or already uses one, whatever concern was passed.
  const told = `${title ?? ""} ${said ?? ""} ${using.map(describe).join(" ")}`;
  const dandruff = /dandruff|flak|रूसी|rusi\b|roosi/i.test(told);
  const rank = (needConcern, budget) => products.filter((p) => p.recommendable && p.market === market && !used.has(p.sku) && kinds.includes(p.category)
    && !avoid?.test(p.name) && (dandruff || !/dandruff/i.test(p.name)) && !concerns.some((name) => CONCERNS[name].avoid?.test(p.name)) && !OTHER_USE.test(p.name) && (HAIR.includes(p.category) || !ON_HAIR.test(p.name))
    && (p.category === "Eye care" || !ON_EYES.test(p.name)) && (!budget || p.price_minor <= budget)).map((p) => {
    const suits = concerns.filter((name) => p.concerns.includes(name) || CONCERNS[name].words.test(p.name));
    let score = 0;
    concerns.forEach((name, i) => {
      const weight = i === 0 ? 1 : 0.6;
      if (p.concerns.includes(name)) score += 5 * weight;
      if (CONCERNS[name].words.test(p.name)) score += 4 * weight;
    });
    const { same, points } = likeness(p, suits);
    score += points;
    if (p.review === "Existing") score += 2;
    if (level === "luxury") score += p.price_minor >= PREMIUM[market][1] ? 9 : p.price_minor >= PREMIUM[market][0] ? 5 : -9;
    else if (level === "budget") score += p.price_minor <= high / 2 ? 4 : -4;
    else if (p.price_minor >= low && p.price_minor <= high) score += 3;
    else if (p.price_minor > high * 1.5) score -= 3;
    return { product: p, suits, same, score };
  }).filter((entry) => !needConcern || entry.suits.length > 0 || likes.some((item) => item.category === entry.product.category))
    .sort((a, b) => b.score - a.score || a.product.price_minor - b.product.price_minor || a.product.sku.localeCompare(b.product.sku));

  const budget = maxPrice > 0 ? Math.round(maxPrice * 100) : null;
  let ranked = rank(true, budget);
  if (ranked.length === 0) ranked = rank(true, null);
  if (ranked.length === 0) ranked = rank(false, null);

  const picks = [];
  const brands = new Set();
  const take = (entry) => { picks.push(entry); brands.add(brand(entry.product.name)); };
  for (const kind of kinds) { // one of each type first, so the picks work together
    if (picks.length >= limit) break;
    const options = ranked.filter((e) => e.product.category === kind);
    const entry = options.find((e) => !brands.has(brand(e.product.name)) && e.score >= options[0].score - 3) ?? options[0];
    if (entry) take(entry);
  }
  for (const fresh of [true, false]) {
    for (const entry of ranked) {
      if (picks.length >= limit) break;
      if (!picks.includes(entry) && (!fresh || !brands.has(brand(entry.product.name)))) take(entry);
    }
  }
  const replaceable = [...likes]; // each current product is paired with one suggestion of its own type
  const replacedBy = (kind) => {
    const i = replaceable.findIndex((item) => item.category === kind);
    return i < 0 ? null : replaceable.splice(i, 1)[0];
  };
  return {
    market,
    concerns,
    using,
    recommended: picks.map(({ product, suits, same }) => ({
      sku: product.sku, name: product.name, category: product.category, price: product.price_minor / 100,
      currency: market === "US" ? "USD" : "INR", url: product.product_url, image: product.image_url ?? null, for: suits, shares: same, level: levelOf(product),
      concern: String(title || suits[0] || concerns[0] || product.category).slice(0, 60), reason: said ? String(said).slice(0, 300) : null, replaces: replacedBy(product.category),
    })),
  };
}
