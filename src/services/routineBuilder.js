import { isMedicine } from "./medicines.js";
import { recommendProducts, recommendProductsTool } from "./productRecommender.js";

// A face oil does not replace a moisturiser, and nobody sprays on enough of a mist to be protected.
const UNSUITED = { Cleanser: /\bmask\b|scrub|\bbody\b|\bhand\b/i, Moisturiser: /\boils?\b(?![ -]?(?:free|control))|\bbody\b|\bhand\b|\bfoot\b/i, Sunscreen: /\bmist\b|spray|stick|powder|\blip\b|\bbody\b/i };
const STRONG = /retinol|retinal|glycolic|\bAHA\b|\bBHA\b|peel|salicylic/i; // never in the everyday steps
const shared = recommendProductsTool.parameters.properties;

export const createRoutineTool = {
  type: "function",
  name: "create_routine",
  description: "Make a complete routine and put it in the user's Noyela app. Call it when they ask for a routine or plan, want everything fixed together, or ask for a cheaper or more luxurious version of their routine. Do not announce it.",
  parameters: {
    type: "object",
    properties: {
      area: { type: "string", enum: ["Skin", "Hair"] },
      market: shared.market,
      concerns: shared.concerns,
      current_products: shared.current_products,
      price_level: shared.price_level,
    },
    required: ["area", "market", "concerns", "current_products", "price_level"],
  },
};

const PLANS = {
  Skin: [
    { category: "Cleanser", periods: ["Morning", "Night"], how: "Massage on damp skin for half a minute, then rinse." },
    { category: "Serum", periods: ["Morning"], how: "Two or three drops on clean skin. Patch test first." },
    { category: "Moisturiser", periods: ["Morning", "Night"], how: "A thin layer over the whole face." },
    { category: "Sunscreen", periods: ["Morning"], how: "Two finger lengths as the last step. Again every three hours outdoors." },
  ],
  Hair: [
    { category: "Shampoo", periods: ["Wash day"], how: "Massage into the scalp and rinse well." },
    { category: "Conditioner", periods: ["Wash day"], how: "On the lengths only, two minutes, then rinse." },
    { category: "Hair care", periods: ["Once a week"], how: "A small amount, before washing." },
  ],
};
const DEFAULT_CONCERN = { Cleanser: "Hydration", Serum: "Glow", Moisturiser: "Hydration", Sunscreen: "Sun protection", Shampoo: "Dry hair", Conditioner: "Dry hair", "Hair care": "Dry hair" };

// One product per step, keeping what the user already has. Gentle by design: at most one treatment product.
export function buildRoutine(products, args = {}, { exclude = [] } = {}) {
  const area = args.area === "Hair" ? "Hair" : "Skin";
  const market = args.market === "US" ? "US" : "IN";
  const owned = (Array.isArray(args.current_products) ? args.current_products : []).filter((item) => item?.name && !isMedicine(item));
  const steps = [];
  for (const plan of PLANS[area]) {
    const have = owned.find((item) => item.category === plan.category);
    let step;
    if (have) step = { name: have.details?.name && have.details.name.length < 60 ? have.details.name : have.name, owned: true, price: 0, image: have.image ?? null, url: null, sku: have.sku ?? null };
    else {
      const concerns = [...new Set([...(args.concerns ?? []), DEFAULT_CONCERN[plan.category]])];
      const pick = recommendProducts(products, { market, concerns, category: plan.category, current_products: [], price_level: args.price_level }, { limit: 1, exclude, avoid: UNSUITED[plan.category] ? new RegExp(`${STRONG.source}|${UNSUITED[plan.category].source}`, "i") : STRONG }).recommended
        .find((item) => item.category === plan.category);
      if (!pick) continue;
      step = { name: pick.name, owned: false, price: pick.price, image: pick.image, url: pick.url, sku: pick.sku, level: pick.level };
    }
    for (const period of plan.periods) steps.push({ period, category: plan.category, how: plan.how, ...step });
  }
  const toBuy = [...new Map(steps.filter((step) => !step.owned).map((step) => [step.sku, step])).values()];
  const order = ["Morning", "Night", "Wash day", "Once a week"];
  steps.sort((a, b) => order.indexOf(a.period) - order.indexOf(b.period));
  return { area, market, price_level: args.price_level ?? "mid", steps, toBuy, total: Math.round(toBuy.reduce((sum, step) => sum + step.price, 0) * 100) / 100, currency: market === "US" ? "USD" : "INR" };
}
