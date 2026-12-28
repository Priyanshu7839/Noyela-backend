export const logger = Object.freeze({
  info(message, context = {}) {
    console.info(message, JSON.stringify(context));
  },
  warn(message, context = {}) {
    console.warn(message, JSON.stringify(context));
  },
  error(message, context = {}) {
    console.error(message, JSON.stringify(context));
  },
});
