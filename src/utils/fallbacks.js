export function logFallback(name, { trigger, action, userHears }) {
  console.warn(`FALLBACK: ${name}`, JSON.stringify({ trigger, action, userHears }));
}
