const EXPLICIT_CONFIRMATION = /^(?:yes(?:,? please)?|yeah(?:,? please)?|yep(?:,? please)?|sure|i am sure|i'm sure|i confirm|please do|go ahead|please end it|end it now|end the conversation|confirm)(?:[.!]*)$/i;
const GOODBYE_INTENT = /\b(?:bye|goodbye|good bye|see you|that'?s all|that is all|i'?m done|i am done|we'?re done|we are done|all done|end (?:the|this) (?:conversation|chat|scan|session)|stop (?:the )?(?:conversation|chat|scan)|talk (?:to you )?later)\b/i;

// Transcripts with no letters or digits (empty, ".", "...") are noise, not user speech.
export function hasSpeechContent(text) {
  return /[\p{L}\p{N}]/u.test(String(text ?? ""));
}

export class EndConfirmationGate {
  constructor() {
    this.awaitingReply = false;
    this.confirmations = 0;
    this.goodbyeHeard = false;
  }

  request() {
    this.awaitingReply = true;
  }

  // True only if the user clearly asked to end and has not moved on since.
  hasGoodbyeIntent() {
    return this.goodbyeHeard;
  }

  observeUserText(text) {
    const clean = String(text ?? "").trim();
    if (!hasSpeechContent(clean)) return; // noise must not reset or advance the gate
    const isYes = EXPLICIT_CONFIRMATION.test(clean);
    if (GOODBYE_INTENT.test(clean)) this.goodbyeHeard = true;
    else if (!isYes) this.goodbyeHeard = false;

    if (!this.awaitingReply) return;
    if (isYes) this.confirmations += 1;
    else this.confirmations = 0;
    this.awaitingReply = false;
  }

  consume() {
    if (this.confirmations < 2) return false;
    this.confirmations = 0;
    return true;
  }
}

export function endConfirmationQuestion(confirmationCount) {
  if (confirmationCount === 1) {
    return "Please confirm one more time: should I end this face scan conversation and prepare your report now? Please answer yes or no.";
  }
  return "Are you sure you want to end this face scan conversation and prepare your report now? Please answer yes or no.";
}
