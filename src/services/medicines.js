// Medicines a user may mention. Noyela never recommends one, and never offers a cosmetic in place of one.
const MEDICINE = /minoxidil|finasteride|dutasteride|tretinoin|isotretinoin|adapalene|hydroquinone|clobetasol|betamethasone|mometasone|hydrocortisone|clindamycin|erythromycin|ketoconazole|benzoyl|azelaic|spironolactone|steroid|antibiotic|prescri|\btablets?\b|\bmedicines?\b|\bmedication|मिनॉक्सिडिल|मिनोक्सिडिल|दवा/i;

// Takes a name, or a product whose web lookup may say it is a medicine.
export const isMedicine = (item) => item?.details?.is_medicine === true || MEDICINE.test(String(item?.name ?? item ?? ""));

// The active ingredient a name mentions, so "Minoxidil" and "Minoxidil hair solution" count as one.
const ACTIVE = /minoxidil|finasteride|dutasteride|tretinoin|isotretinoin|adapalene|hydroquinone|clobetasol|betamethasone|mometasone|hydrocortisone|clindamycin|erythromycin|ketoconazole|benzoyl|azelaic|spironolactone/;
export function activeIngredient(name) {
  const text = String(name ?? "").toLowerCase().replace(/मिनॉक्सिडिल|मिनोक्सिडिल/g, "minoxidil");
  return text.match(ACTIVE)?.[0] ?? null;
}
