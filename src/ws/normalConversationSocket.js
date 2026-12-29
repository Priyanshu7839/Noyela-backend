import { randomUUID } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";

import { config } from "../config/env.js";
import { getPool } from "../db/pool.js";
import { ConversationRecord } from "../services/conversationRecord.js";
import { ConversationManager } from "../services/conversationManager.js";
import { EndConfirmationGate, endConfirmationQuestion, hasSpeechContent } from "../services/endConfirmationGate.js";
import { NormalConversationPrompt } from "../prompts/normalConversationPrompt.js";
import { endConversationTool, isBenignRealtimeError, openRealtimeSession, requestEndConfirmationTool } from "../services/realtimeSession.js";
import { discardScan, startScanFromImage } from "../services/normalScanHandoff.js";
import { judgeOverlap } from "../services/overlapSpeech.js";
import { loadProducts, runProductTool } from "../services/productCatalog.js";
import { noteProductTool, recommendProductsTool } from "../services/productRecommender.js";
import { transcriptStore } from "../services/transcriptStore.js";
import { triggerReport } from "../services/reportTrigger.js";
import { describeMemory, openingNote, productWords, readProductMemory } from "../services/userProducts.js";
import { createRoutineTool } from "../services/routineBuilder.js";
import { logFallback } from "../utils/fallbacks.js";
import { logger } from "../utils/logger.js";
import { trackMirror } from "../services/mirrors.js";
import { authorizeUpgrade } from "./socketUser.js";

const IDLE_ANSWER_MS = 25_000; // how long she waits after asking "are you still there?"
const MAX_AUDIO_BYTES = 15 * 1024 * 1024;
const MAX_SCAN_IMAGE_BYTES = 10 * 1024 * 1024;
const SCAN_CAPTURE_TIMEOUT_MS = 90_000;
const startFaceScanTool = {
  type: "function",
  name: "start_face_scan",
  description: "Take a photo of the user with the mirror. Use it when they want to know about their face, hair or looks, and again whenever you need a new or closer look.",
  parameters: { type: "object", properties: {}, required: [] },
};
const SCAN_CHECK = "scan_check";
const FACE_CHECK = "face_check";
const FACE_CHECK_TIMEOUT_MS = 5_000;
const MAX_PHOTOS = 8; // per conversation, to keep its cost and context bounded
const MAX_RETAKES = 2; // then the photo is used as it is
const scanCheckTool = (name, description) => ({
  type: "function", name, description, parameters: { type: "object", properties: {}, required: [] },
});
const knownUserIds = new Set(); // users already found in the database since startup

const stayQuietTool = {
  type: "function",
  name: "stay_quiet",
  description: "Say nothing, because the last words were clearly other people talking to each other and not to you.",
  parameters: { type: "object", properties: {}, required: [] },
};

function send(socket, payload, callback) {
  if (socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(payload), callback);
  return true;
}

function rejectUpgrade(socket, status, message) {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n${message}`); // end, so the reason still arrives
}

function close(socket, code, reason) {
  if (socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING) {
    socket.close(code, reason);
  }
}

function addFunctionOutput(realtimeSocket, callId, output) {
  if (realtimeSocket.readyState !== WebSocket.OPEN) return;
  realtimeSocket.send(JSON.stringify({
    type: "conversation.item.create",
    item: { type: "function_call_output", call_id: callId, output: JSON.stringify(output) },
  }));
}

function sendFunctionOutput(realtimeSocket, callId, output) {
  if (realtimeSocket.readyState !== WebSocket.OPEN) return;
  addFunctionOutput(realtimeSocket, callId, output);
  realtimeSocket.send(JSON.stringify({ type: "response.create", response: { output_modalities: ["audio"] } }));
}

const HINGLISH = /\b(?:main|mai|mein|hai|hain|hoon|hun|hu|ho|karta|karti|karte|karu|karun|kya|kyu|kyun|kaise|kaisa|kaisi|nahi|nahin|mera|meri|mere|mujhe|aur|bhi|thoda|theek|thik|accha|acha|achha|lagta|lagti|lagata|lagati|raha|rahi|chahiye|batao|bolo|wala|wali)\b/gi;

// She answers from the sound alone and sometimes mishears it ("under eyes" as "dandruff"), so give her the transcript too.
function addTranscript(state, text) {
  if (state.realtimeSocket?.readyState !== WebSocket.OPEN) return;
  state.realtimeSocket.send(JSON.stringify({
    type: "conversation.item.create",
    item: { type: "message", role: "system", content: [{ type: "input_text", text: `Transcript of what the user just said: "${text.slice(0, 1000)}". It and what you heard can each contain a wrong word. Go with what fits the conversation, for example \"shampoo\" rather than \"channel\", and just carry on. Only ask if you truly cannot tell. Never mention the transcript.` }] },
  }));
}

// In a long English chat the model tends to answer a Hindi question in English, so point out each switch.
function noteLanguage(state, text) {
  const hindi = (text.match(/\p{Script=Devanagari}/gu) ?? []).length;
  const latin = (text.match(/\p{Script=Latin}/gu) ?? []).length;
  if (hindi + latin < 8) return; // too short to tell
  const language = hindi > latin ? "Hindi" : (text.match(HINGLISH) ?? []).length >= 2 ? "Hinglish, Hindi in Latin letters mixed with English words" : "English";
  if (language === state.language && language === "English") return;
  const first = state.language === null && language === "English";
  state.language = language;
  state.record.language = language.split(",")[0];
  if (first || state.realtimeSocket?.readyState !== WebSocket.OPEN) return;
  state.realtimeSocket.send(JSON.stringify({
    type: "conversation.item.create",
    item: { type: "message", role: "system", content: [{ type: "input_text", text: `The user speaks ${language}. Your next reply, all of it, must be in ${language.split(",")[0]} too${language !== "English" ? ", using feminine forms for yourself" : ""}.` }] },
  }));
}

// Server VAD runs with create_response=false, so replies are created here, only
// after a non-empty user transcript. At most one response is in flight at a time.
function requestReply(state) {
  if (state.realtimeSocket?.readyState !== WebSocket.OPEN) return;
  if (state.openResponseIds.size > 0 || state.replySent) {
    state.replyQueued = true;
    return;
  }
  state.replySent = true;
  state.realtimeSocket.send(JSON.stringify({ type: "response.create", response: { output_modalities: ["audio"] } }));
}

function cancelActiveResponse(state) {
  state.replyQueued = false;
  const ids = [...state.openResponseIds];
  for (const id of ids) state.staleResponseIds.add(id);
  state.activeResponseIds.clear();
  // response.cancel with nothing active is an OpenAI error, so only send it when one is open.
  if (ids.length > 0 && state.realtimeSocket?.readyState === WebSocket.OPEN) {
    state.realtimeSocket.send(JSON.stringify({ type: "response.cancel" }));
  }
}

// Sound that arrives while a reply is being prepared may be the user adding to
// their question, so hold that reply until the transcript shows what it was.
// Once she is audible the Pi decides about interruptions (audio.interrupt).
function holdUnspokenReply(state) {
  if (state.activeResponseIds.size === 0) return;
  if ([...state.activeResponseIds].some((id) => state.audibleResponseIds.has(id))) return;
  if (state.awaitingScanImage || state.pendingToolOutput || state.pendingEnd) return;
  cancelActiveResponse(state);
  state.replyHeld = true;
}

// Ask the model, outside the conversation, whether words spoken during a scan refuse it.
function checkScanRefusal(state, text) {
  if (state.realtimeSocket?.readyState !== WebSocket.OPEN) return;
  state.realtimeSocket.send(JSON.stringify({
    type: "response.create",
    response: {
      conversation: "none",
      metadata: { purpose: SCAN_CHECK, call_id: state.scanToolCallId },
      output_modalities: ["text"],
      tool_choice: "required",
      tools: [
        scanCheckTool("cancel_face_scan", "The user refuses the face scan or wants it stopped."),
        scanCheckTool("continue_face_scan", "Anything else."),
      ],
      instructions: "A smart mirror is taking a face scan photo. Decide whether the user's words, in any language, ask to stop, cancel, skip or refuse the scan. If so call cancel_face_scan. For anything else, including unrelated talk, call continue_face_scan.",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }],
    },
  }));
}

// Resolves to null when the photo is fine, or to why it should be taken again.
// Glasses, light and blur are never a reason. No answer in time counts as fine.
function checkFace(state, message) {
  return new Promise((resolve) => {
    const id = randomUUID();
    const finish = (reason) => {
      clearTimeout(timer);
      state.faceChecks.delete(id);
      resolve(reason);
    };
    const timer = setTimeout(() => finish(null), FACE_CHECK_TIMEOUT_MS);
    state.faceChecks.set(id, finish);
    state.realtimeSocket.send(JSON.stringify({
      type: "response.create",
      response: {
        conversation: "none",
        metadata: { purpose: FACE_CHECK, id },
        output_modalities: ["text"],
        tool_choice: "required",
        tools: [
          scanCheckTool("face_ok", "The face is towards the camera and nothing hides part of it."),
          scanCheckTool("face_covered", "Something hides part of the face: a hand, mask, scarf, phone, or hair over the eyes."),
          scanCheckTool("face_turned", "The face is clearly turned away, up or down."),
        ],
        instructions: "Check a photo taken by a mirror before it is used. Glasses, a beard, a moustache, a slight tilt, closed eyes, dim or bright light, shadows and blur are all fine: call face_ok. Call face_covered only if something other than glasses hides part of the forehead, eyes, nose, cheeks, mouth or chin. Call face_turned only if the person is clearly not facing the camera. If unsure, call face_ok.",
        input: [{ type: "message", role: "user", content: [{ type: "input_image", image_url: `data:${message.mimeType};base64,${message.image}` }] }],
      },
    }));
  });
}

function handleFaceCheck(event, state) {
  if (event.type !== "response.done") return;
  const called = (event.response.output ?? []).map((item) => item.name);
  const reason = called.includes("face_covered") ? "covered" : called.includes("face_turned") ? "straight" : null;
  state.faceChecks.get(event.response.metadata.id)?.(reason);
}

function requestRetake(state, saving, reason) {
  saving.cancelled = true; // the copy being saved is deleted as soon as it is stored
  state.retakes += 1;
  state.scanSaving = null;
  state.awaitingScanImage = true;
  clearTimeout(state.scanTimer);
  state.scanTimer = setTimeout(() => failScan(state, "capture_timeout"), SCAN_CAPTURE_TIMEOUT_MS);
  state.pauseIdle();
  send(state.client, { type: "scan.retake", reason, maxBytes: MAX_SCAN_IMAGE_BYTES });
}

function handleScanCheck(event, state) {
  if (event.type !== "response.done") return;
  if (!event.response.output?.some((item) => item.name === "cancel_face_scan")) return;
  // Ignore a late answer about a scan that has already finished or been replaced.
  if (!state.scanToolCallId || event.response.metadata.call_id !== state.scanToolCallId) return;
  const callId = state.scanToolCallId;
  clearTimeout(state.scanTimer);
  if (state.scanSaving) state.scanSaving.cancelled = true;
  state.scanSaving = null;
  state.awaitingScanImage = false;
  state.scanStartSent = false;
  state.scanRequestStarted = false;
  state.scanToolCallId = null;
  send(state.client, { type: "scan.cancel" });
  addFunctionOutput(state.realtimeSocket, callId, {
    status: "cancelled",
    message: "The user asked not to be scanned. Say briefly that the scan is cancelled and continue the conversation. Do not start a scan again unless they ask for one.",
  });
  requestReply(state);
  state.touch();
}

// Nobody has said anything for IDLE_MS: ask once, then close if there is still no answer.
function handleIdle(state) {
  if (state.closed || state.manager?.ended) return;
  if (state.openResponseIds.size > 0 || state.replySent || state.scanToolCallId) return state.touch();
  if (state.idleAsked) return state.finish("user_silent");
  state.idleAsked = true;
  state.idleTimer = setTimeout(() => handleIdle(state), IDLE_ANSWER_MS);
  if (state.realtimeSocket?.readyState !== WebSocket.OPEN) return;
  state.realtimeSocket.send(JSON.stringify({
    type: "conversation.item.create",
    item: { type: "message", role: "system", content: [{ type: "input_text", text: "The user has said nothing for two minutes. In one short, friendly sentence, in the language of the conversation, ask if they are still there and say you will close soon if not. Do not call any tool." }] },
  }));
  requestReply(state);
}

function failScan(state, reason) {
  if (!state.awaitingScanImage) return false;
  clearTimeout(state.scanTimer);
  state.awaitingScanImage = false;
  state.scanStartSent = false;
  state.scanRequestStarted = false;
  logFallback("face scan capture failed on the Pi", {
    trigger: `The Pi reported scan.error or never sent scan.image (reason: ${reason}).`,
    action: "Keep the same WebSocket open, resume the idle timer, and return an unavailable tool result so the model invites a retry.",
    userHears: "Noyela says it could not get a clear photo and invites the user to try again.",
  });
  if (state.scanToolCallId) {
    sendFunctionOutput(state.realtimeSocket, state.scanToolCallId, {
      status: "unavailable",
      reason,
      message: "The camera could not get a clear front photo. Tell the user warmly and briefly, and invite them to try again when ready.",
    });
    state.scanToolCallId = null;
  }
  state.touch();
  return true;
}

async function handleRealtimeEvent(event, state) {
  const { client, realtimeSocket, userId, port } = state;
  const purpose = event.response?.metadata?.purpose;
  if (purpose === SCAN_CHECK || purpose === FACE_CHECK) {
    if (event.type === "response.created") state.scanCheckIds.add(event.response.id);
    if (event.type === "response.done") state.scanCheckIds.delete(event.response.id);
    return purpose === SCAN_CHECK ? handleScanCheck(event, state) : handleFaceCheck(event, state);
  }
  if (state.scanCheckIds.has(event.response_id)) return;
  if (event.type === "response.output_audio.delta") {
    if (state.staleResponseIds.has(event.response_id)) return;
    state.audibleResponseIds.add(event.response_id);
    send(client, {
      type: "audio",
      format: "pcm16-24000-mono",
      itemId: event.item_id,
      contentIndex: event.content_index,
      responseId: event.response_id,
      audio: event.delta,
    });
    return;
  }
  if (event.type === "response.created" && event.response?.id) {
    state.replySent = false;
    state.openResponseIds.add(event.response.id);
    if (!state.staleResponseIds.has(event.response.id)) state.activeResponseIds.add(event.response.id);
    return;
  }
  if (event.type === "input_audio_buffer.speech_started") {
    holdUnspokenReply(state);
    send(client, { type: "speech_started", itemId: event.item_id });
    return;
  }
  if (event.type === "response.output_audio_transcript.delta") {
    if (state.spoken.itemId !== event.item_id) state.spoken = { itemId: event.item_id, text: "" };
    state.spoken.text += event.delta ?? "";
    if (state.scanId) await transcriptStore.append(state.scanId, event.item_id, "assistant", event.delta);
    send(client, { type: "transcript_delta", role: "assistant", itemId: event.item_id, delta: event.delta });
    return;
  }
  if (event.type === "response.output_audio_transcript.done") {
    if (state.scanId) await transcriptStore.replace(state.scanId, event.item_id, "assistant", event.transcript);
    state.record.addMessage(event.item_id, "assistant", event.transcript);
    send(client, { type: "transcript", role: "assistant", itemId: event.item_id, text: event.transcript, final: true });
    return;
  }
  if (event.type === "conversation.item.input_audio_transcription.delta") {
    if (state.scanId) await transcriptStore.append(state.scanId, event.item_id, "user", event.delta);
    send(client, { type: "transcript_delta", role: "user", itemId: event.item_id, delta: event.delta });
    return;
  }
  if (event.type === "conversation.item.input_audio_transcription.completed"
    || event.type === "conversation.item.input_audio_transcription.failed") {
    const text = event.type.endsWith(".completed") ? event.transcript : "";
    const overlap = state.overlap; // the Pi lowered her voice and waits for audio.clear or audio.resume
    const verdict = !hasSpeechContent(text) ? "ignore" : overlap ? judgeOverlap(text, state.spoken.text) : "stop";
    state.overlap = verdict === "hold"; // still paused, so the next words are judged the same way
    if (verdict !== "stop") {
      if (overlap && verdict === "ignore") send(client, { type: "audio.resume" });
      logFallback("empty user transcript ignored", {
        trigger: "OpenAI detected speech but the transcript was empty or had no words (usually speaker echo or room noise).",
        action: "Drop the turn: no reply is created, the end-confirmation gate is untouched, and the audio item is deleted from the conversation.",
        userHears: "Nothing; Noyela does not respond to noise.",
      });
      if (event.item_id && realtimeSocket.readyState === WebSocket.OPEN) {
        realtimeSocket.send(JSON.stringify({ type: "conversation.item.delete", item_id: event.item_id }));
      }
      if (state.replyHeld) {
        state.replyHeld = false; // it was only noise: give the reply it held back
        requestReply(state);
      }
      return;
    }
    state.replyHeld = false;
    state.idleBefore = { since: state.idleSince, asked: state.idleAsked }; // restored if the words were not for her
    state.touch();
    state.endGate.observeUserText(text);
    if (state.scanId) await transcriptStore.replace(state.scanId, event.item_id, "user", text);
    state.record.addMessage(event.item_id, "user", text);
    send(client, { type: "transcript", role: "user", itemId: event.item_id, text, final: true });
    // Do not talk over a scan; only find out whether the user refuses it.
    if (state.scanToolCallId) {
      if (overlap) send(client, { type: "audio.resume" }); // keep giving camera hints meanwhile
      checkScanRefusal(state, text);
      return;
    }
    addTranscript(state, text);
    noteLanguage(state, text);
    // Real words stop what she is saying; noise never gets this far.
    state.cutOff = overlap;
    cancelActiveResponse(state);
    send(client, { type: "audio.clear" });
    requestReply(state);
    return;
  }

  if (event.type === "response.function_call_arguments.done" && event.name === "start_face_scan") {
    if (state.scanIds.length >= MAX_PHOTOS) {
      // Every function call needs an output, otherwise the model goes silent.
      state.pendingToolOutput = {
        callId: event.call_id,
        output: { status: "enough_photos", message: "No more photos in this conversation. Answer from the newest image." },
      };
      return;
    }
    if (state.scanRequestStarted) return;
    state.scanRequestStarted = true;
    state.awaitingScanImage = true;
    state.retakes = 0;
    state.scanToolCallId = event.call_id;
    state.pauseIdle(); // the Pi sends no mic audio while it captures
  }

  if (event.type === "response.function_call_arguments.done" && event.name === "stay_quiet") {
    if (state.cutOff) send(client, { type: "audio.restore" }); // the words were not for her after all: she goes on
    state.cutOff = false;
    addFunctionOutput(realtimeSocket, event.call_id, { status: "quiet" }); // no response.create: she stays silent
    // Other people talking must not keep the conversation open.
    state.touch(state.idleBefore.since);
    if (state.idleBefore.asked) {
      state.idleAsked = true;
      clearTimeout(state.idleTimer);
      state.idleTimer = setTimeout(() => handleIdle(state), IDLE_ANSWER_MS / 2);
    }
    return;
  }

  if (event.type === "response.function_call_arguments.done" && ["recommend_products", "note_product", "create_routine"].includes(event.name)) {
    state.pendingToolOutput = { callId: event.call_id, output: await runProductTool(event.name, event.arguments, state.record) };
    return;
  }

  const rejectEnd = () => {
    logFallback("end request without a clear goodbye", {
      trigger: "The model asked to end the conversation but the latest non-empty user transcript was not a goodbye.",
      action: "Reject the tool call and tell the model to continue the conversation.",
      userHears: "Noyela keeps talking normally.",
    });
    state.pendingToolOutput = {
      callId: event.call_id,
      output: {
        status: "rejected",
        message: "The user has not asked to end. Continue the conversation normally and do not ask about ending.",
      },
    };
  };

  if (event.type === "response.function_call_arguments.done" && event.name === "end_conversation") {
    if (!state.endGate.hasGoodbyeIntent()) {
      rejectEnd();
    } else if (!state.manager) {
      state.pendingEnd = true; // normal conversation: a clear goodbye is enough
    } else if (state.endGate.consume()) {
      state.pendingEnd = true;
    } else {
      state.endGate.request();
      state.pendingToolOutput = {
        callId: event.call_id,
        output: {
          status: "not_confirmed",
          message: `Do not end the conversation. Ask the user for explicit confirmation by saying: ${endConfirmationQuestion(state.endGate.confirmations)}`,
        },
      };
    }
    return;
  }

  if (event.type === "response.function_call_arguments.done" && event.name === "request_end_confirmation") {
    if (!state.endGate.hasGoodbyeIntent()) {
      rejectEnd();
    } else if (!state.manager) {
      state.pendingToolOutput = {
        callId: event.call_id,
        output: { status: "not_needed", message: "There is no face scan to confirm. Say a short farewell and call end_conversation." },
      };
    } else {
      state.endGate.request();
      state.pendingToolOutput = {
        callId: event.call_id,
        output: {
          status: "confirmation_required",
          message: `Ask the user this exact confirmation question and wait for a clear yes or no: ${endConfirmationQuestion(state.endGate.confirmations)}`,
        },
      };
    }
    return;
  }

  if (event.type === "response.done") {
    if (event.response?.id) {
      state.activeResponseIds.delete(event.response.id);
      state.staleResponseIds.delete(event.response.id);
      state.openResponseIds.delete(event.response.id);
      state.audibleResponseIds.delete(event.response.id);
    }
    state.replySent = false;
    if (event.response?.usage?.input_tokens) {
      send(client, { type: "usage", inputTokens: event.response.usage.input_tokens });
    }
    send(client, { type: "response_done", responseId: event.response?.id });
    if (state.pendingToolOutput) {
      const pending = state.pendingOutputs.at(-1);
      for (const other of state.pendingOutputs.slice(0, -1)) addFunctionOutput(realtimeSocket, other.callId, other.output);
      state.pendingToolOutput = null;
      state.replyQueued = false; // the tool-output response answers the latest turn
      state.replySent = true;
      sendFunctionOutput(realtimeSocket, pending.callId, pending.output);
    } else if (state.replyQueued) {
      state.replyQueued = false;
      if (!state.scanToolCallId) requestReply(state);
    }
    if (state.pendingEnd) {
      state.pendingEnd = false;
      state.finish("model_end");
      return;
    }
    if (state.awaitingScanImage && !state.scanStartSent) {
      state.scanStartSent = true;
      clearTimeout(state.scanTimer);
      state.scanTimer = setTimeout(() => failScan(state, "capture_timeout"), SCAN_CAPTURE_TIMEOUT_MS);
      send(client, {
        type: "scan.start",
        capture: "front",
        mimeTypes: ["image/jpeg", "image/png"],
        maxBytes: MAX_SCAN_IMAGE_BYTES,
      });
    }
    return;
  }

  if (event.type === "error") {
    if (isBenignRealtimeError(event.error)) {
      if (/already.has.an?.?active.response/i.test(`${event.error?.code ?? ""} ${event.error?.message ?? ""}`)) {
        // Our response.create was refused; retry when the running response ends.
        state.replySent = false;
        state.replyQueued = true;
      }
      logger.warn("Ignored benign Realtime error", { userId, code: event.error?.code, message: event.error?.message });
      return;
    }
    const text =`${event.error?.code ?? ""} ${event.error?.message ?? ""}`;
    if (/context|token.*limit|limit.*token/i.test(text)) {
      logFallback("normal conversation context limit", {
        trigger: "OpenAI reported a Realtime context or token limit event during normal conversation.",
        action: "Log the event and continue with the remaining model context.",
        userHears: "No warning is spoken; normal conversation continues.",
      });
      send(client, { type: "context_updated" });
      return;
    }
    if (state.manager) {
      logFallback("Realtime event failed during face scan", {
        trigger: "OpenAI returned a non-context Realtime error after a live face scan began.",
        action: "End both sockets, flush saved transcripts, and call /api/analyze for the saved image.",
        userHears: "Noyela says it cannot continue talking, but it will still prepare the scan report.",
      });
      send(client, { type: "message", text: "I can’t continue talking right now, but I’ll still prepare your scan report." });
      void state.manager.end("realtime_event_error");
      return;
    }
    logger.warn("OpenAI Realtime normal conversation error", { userId, code: event.error?.code });
    logFallback("normal conversation Realtime event failed", {
      trigger: "OpenAI returned a non-context Realtime error during normal conversation.",
      action: "Close the normal conversation without starting a scan or report.",
      userHears: "Noyela says it cannot continue the conversation right now.",
    });
    send(client, { type: "message", text: "I can’t continue the conversation right now. Please try again." });
    state.finish("realtime_event_error");
  }
}

async function handleScanImage(message, state) {
  if (!state.awaitingScanImage || !state.scanToolCallId) {
    return send(state.client, { type: "error", message: "No face scan image is currently requested." });
  }
  if (!["image/jpeg", "image/png"].includes(message.mimeType)
    || typeof message.image !== "string"
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(message.image)) {
    return send(state.client, { type: "error", message: "scan.image requires a JPEG or PNG base64 image." });
  }

  const imageData = Buffer.from(message.image, "base64");
  if (imageData.length === 0 || imageData.length > MAX_SCAN_IMAGE_BYTES) {
    return send(state.client, { type: "error", message: "The front image must be between 1 byte and 10 MiB." });
  }
  if (imageData.toString("base64").replace(/=+$/, "") !== message.image.replace(/=+$/, "")) {
    return send(state.client, { type: "error", message: "scan.image must contain valid base64 image data." });
  }

  clearTimeout(state.scanTimer);
  state.awaitingScanImage = false;
  const takenAt = new Date();
  const saving = { cancelled: false };
  state.scanSaving = saving;
  // Checked while the photo is being saved, so a good photo costs no extra time.
  const checked = state.retakes >= MAX_RETAKES ? null : checkFace(state, message).then((reason) => {
    if (reason && !saving.cancelled && !state.closed) requestRetake(state, saving, reason);
  });
  let scan;
  try {
    scan = await startScanFromImage(state.userId, message.mimeType, imageData, state.port);
  } catch (error) {
    if (saving.cancelled) return;
    saving.cancelled = true; // a late face check must not ask for a retake now
    state.scanSaving = null;
    logFallback("live face scan image upload failed", {
      trigger: "The Pi sent a front image, but the backend could not create the scan through /api/scans.",
      action: "Keep the normal WebSocket open, return a failed function result, and invite the user to try the scan again.",
      userHears: "Noyela says the scan could not start and invites the user to try again.",
    });
    logger.error("Live face scan image upload failed", { userId: state.userId, error: error.message });
    state.awaitingScanImage = false;
    state.scanStartSent = false;
    state.scanRequestStarted = false;
    send(state.client, { type: "scan.unavailable", reason: "scan_start_failed" });
    sendFunctionOutput(state.realtimeSocket, state.scanToolCallId, {
      status: "unavailable",
      message: "The face scan could not start. Tell the user warmly and invite them to try again.",
    });
    state.scanToolCallId = null;
    return;
  }

  await checked;
  if (saving.cancelled) {
    await discardScan(scan.scanId).catch((error) => {
      logger.error("Could not discard a cancelled scan", { scanId: scan.scanId, error: error.message });
    });
    return;
  }
  state.scanSaving = null;
  state.scanRequestStarted = false; // she may take another photo later
  state.scanStartSent = false;
  state.scanIds.push(scan.scanId);
  state.record.addImage(scan.scanId, takenAt);
  if (state.manager?.ended) {
    // The conversation closed while this photo was being saved, after the other reports had started.
    await triggerReport(scan.scanId, state.port).catch((error) => logger.error("Report trigger failed", { scanId: scan.scanId, error: error.message }));
    return;
  }
  if (!state.manager) {
    state.scanId = scan.scanId; // transcripts stay with the first photo
    state.manager = new ConversationManager({
      scanId: scan.scanId,
      clientSocket: state.client,
      makeReport: async () => {
        for (const scanId of [...state.scanIds]) { // one after another; a failed one must not stop the rest
          await triggerReport(scanId, state.port).catch((error) => logger.error("Report trigger failed", { scanId, error: error.message }));
        }
      },
      onFinished: () => {},
      timeoutsEnabled: false,
    });
    state.manager.setRealtimeSocket(state.realtimeSocket);
    clearTimeout(state.hardTimer);
  }

  if (state.closed || state.client.readyState !== WebSocket.OPEN) {
    void state.manager.end("client_disconnected");
    return;
  }

  try {
    state.realtimeSocket.send(JSON.stringify({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: state.scanIds.length === 1
            ? "The user has just completed a front-facing face scan. Use this image for the face scan conversation."
            : `New photo, number ${state.scanIds.length} in this conversation, taken just now. This is how the user looks now; earlier photos are older. Answer what made you take it, without starting over.` },
          { type: "input_image", image_url: `data:${message.mimeType};base64,${message.image}` },
        ],
      },
    }));
    send(state.client, { type: "scan.ready", scanId: scan.scanId });
    state.touch();
    sendFunctionOutput(state.realtimeSocket, state.scanToolCallId, { status: "ready", scanId: scan.scanId });
    state.scanToolCallId = null;
  } catch (error) {
    logFallback("face scan image could not reach Realtime", {
      trigger: "The scan record was saved, but its image could not be added to the active Realtime conversation.",
      action: "Close the active conversation and still call /api/analyze for the saved scan image.",
      userHears: "Noyela says it cannot continue the face conversation, but the written report will still be prepared.",
    });
    logger.error("Could not add scan image to Realtime", { scanId: scan.scanId, error: error.message });
    void state.manager.end("realtime_image_context_failed", {
      clientMessage: "I can’t continue the face conversation right now, but I’ll still prepare your scan report.",
    });
  }
}

async function handleClientMessage(raw, { client, realtimeSocket, touch, ended, state }) {
  let message;
  try {
    message = JSON.parse(raw.toString());
  } catch {
    return send(client, { type: "error", message: "Send a JSON protocol message." });
  }
  if (ended()) return;

  if (message.type === "scan.image") return handleScanImage(message, state);

  if (message.type === "scan.error") {
    const reason = typeof message.reason === "string" ? message.reason.slice(0, 60) : "unknown";
    if (!failScan(state, reason)) return send(client, { type: "error", message: "No face scan image is currently requested." });
    return;
  }

  if (message.type === "audio.overlap") {
    touch();
    state.overlap = message.active !== false;
    return;
  }

  if (message.type === "audio.interrupt") {
    touch();
    state.overlap = false;
    state.replyHeld = false;
    cancelActiveResponse(state);
    return;
  }

  if (message.type === "audio.append") {
    if (typeof message.audio !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(message.audio)) {
      return send(client, { type: "error", message: "audio must be base64 PCM16 data." });
    }
    const audioBytes = Buffer.from(message.audio, "base64");
    if (audioBytes.length === 0 || audioBytes.length > MAX_AUDIO_BYTES) {
      return send(client, { type: "error", message: "Audio chunks must contain between 1 byte and 15 MiB." });
    }
    // Sound alone is not the user: only real words count, and the short silent
    // chunks the Pi sends while she is speaking.
    if (!state.idleAsked && audioBytes.length === 1920 && audioBytes.every((byte) => byte === 0)) touch();
    realtimeSocket.send(JSON.stringify({ type: "input_audio_buffer.append", audio: message.audio }));
    return;
  }
  if (message.type === "audio.commit") {
    touch();
    realtimeSocket.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
    return;
  }
  if (message.type === "text.input") {
    if (typeof message.text !== "string" || !message.text.trim()) {
      return send(client, { type: "error", message: "text must be a non-empty string." });
    }
    touch();
    state.endGate.observeUserText(message.text);
    state.record.addMessage(null, "user", message.text);
    realtimeSocket.send(JSON.stringify({
      type: "conversation.item.create",
      item: { type: "message", role: "user", content: [{ type: "input_text", text: message.text }] },
    }));
    noteLanguage(state, message.text);
    requestReply(state);
    return;
  }
  if (message.type === "audio.playback_truncated") {
    if (typeof message.itemId !== "string" || !Number.isInteger(message.contentIndex) || message.contentIndex < 0
      || !Number.isInteger(message.audioEndMs) || message.audioEndMs < 0) {
      return send(client, { type: "error", message: "itemId, a non-negative contentIndex, and a non-negative audioEndMs are required." });
    }
    realtimeSocket.send(JSON.stringify({
      type: "conversation.item.truncate",
      item_id: message.itemId,
      content_index: message.contentIndex,
      audio_end_ms: message.audioEndMs,
    }));
    return;
  }
  const unknownType = typeof message.type === "string" ? message.type.slice(0, 80) : "(missing)";
  send(client, { type: "error", message: `Unknown conversation message type: ${unknownType}.` });
}

export function registerNormalConversationSocket(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 21 * 1024 * 1024 });
  // At startup, load the products. This also opens the slow first database connection before anyone waits for it.
  void loadProducts();
  server.on("upgrade", async (request, socket, head) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname !== "/api/conversations/normal") return;
    const found = await authorizeUpgrade(request, socket, url.searchParams.get("userId"), rejectUpgrade);
    if (!found) return;
    if (!found.insecure) knownUserIds.add(found.userId); // just looked up
    wss.handleUpgrade(request, socket, head, (client) => {
      if (found.mirrorId) trackMirror(found.mirrorId, client);
      if (client.readyState === WebSocket.OPEN) wss.emit("connection", client, request, found.userId, found.name);
    });
  });

  wss.on("connection", (client, _request, userId, name) => {
    // The lookup runs while OpenAI connects. Nothing reaches a user who is not known yet.
    const lookup = getPool().query("SELECT 1 FROM users WHERE id = $1", [userId]).then(({ rowCount }) => {
      if (rowCount > 0) knownUserIds.add(userId);
      else knownUserIds.delete(userId);
      return rowCount > 0 ? null : [1008, "user not found"];
    }, (error) => {
      logger.error("Normal conversation user lookup failed", { error: error.message });
      return knownUserIds.has(userId) ? null : [1011, "user lookup failed"];
    });
    const allowed = knownUserIds.has(userId) ? Promise.resolve() : lookup;
    let realtimeSocket;
    let ended = false;
    let eventQueue = allowed;
    const state = {
      client,
      closed: false,
      userId,
      record: new ConversationRecord(userId),
      port: server.address().port,
      pendingScan: null,
      scanRequestStarted: false,
      awaitingScanImage: false,
      endGate: new EndConfirmationGate(),
      // One reply can call several tools, and each call needs its output. Setting adds one, null clears them.
      pendingOutputs: [],
      get pendingToolOutput() { return this.pendingOutputs[0] ?? null; },
      set pendingToolOutput(output) { this.pendingOutputs = output ? [...this.pendingOutputs, output] : []; },
      pendingEnd: false,
      scanStartSent: false,
      scanToolCallId: null,
      scanId: null,
      scanIds: [],
      manager: null,
      activeResponseIds: new Set(),
      staleResponseIds: new Set(),
      openResponseIds: new Set(),
      audibleResponseIds: new Set(),
      scanCheckIds: new Set(),
      scanSaving: null,
      faceChecks: new Map(),
      retakes: 0,
      replyHeld: false,
      overlap: false,
      cutOff: false,
      spoken: { itemId: null, text: "" },
      replySent: false,
      replyQueued: false,
      scanTimer: null,
      idleTimer: null,
      hardTimer: null,
      idleSince: Date.now(),
      idleBefore: { since: Date.now(), asked: false },
      idleAsked: false,
      language: null,
      pauseIdle: () => clearTimeout(state.idleTimer),
      touch: null,
      finish: (reason) => {
        if (state.manager) return state.manager.end(reason);
        if (ended) return;
        ended = true;
        state.closed = true;
        clearTimeout(state.idleTimer);
        clearTimeout(state.hardTimer);
        clearTimeout(state.scanTimer);
        send(client, { type: "status", status: "ending", reason });
        close(client, 1000, reason);
        close(realtimeSocket, 1000, reason);
      },
    };
    const touch = (since = Date.now()) => {
      clearTimeout(state.idleTimer);
      if (ended || state.manager?.ended) return;
      state.idleSince = since;
      state.idleAsked = false;
      if (state.awaitingScanImage) return; // the Pi is taking a photo; scanTimer bounds this
      state.idleTimer = setTimeout(() => handleIdle(state), Math.max(1_000, config.idleMs - (Date.now() - since)));
    };
    state.touch = touch;
    state.record.onDetails = (name, details) => {
      if (ended || state.manager?.ended || state.realtimeSocket?.readyState !== WebSocket.OPEN) return;
      const facts = [`its full name is ${details.name}`, details.made_for?.length && `it is made for ${details.made_for.join(", ")}`, details.key_ingredients?.length && `its main ingredients include ${details.key_ingredients.join(", ")}`];
      state.realtimeSocket.send(JSON.stringify({
        type: "conversation.item.create",
        item: { type: "message", role: "system", content: [{ type: "input_text", text: `Facts about the ${name} the user uses, for when they matter: ${facts.filter(Boolean).join("; ")}. Do not bring this up by yourself or say where it comes from. Recipes change, so for allergies they should check the label.` }] },
      }));
    };
    void lookup.then((refusal) => {
      if (!refusal || ended || state.manager) return;
      send(client, { type: "error", message: "User not found." });
      ended = true;
      state.closed = true;
      clearTimeout(state.idleTimer);
      clearTimeout(state.hardTimer);
      close(client, ...refusal);
      close(realtimeSocket, 1000, refusal[1]);
    });
    state.hardTimer = setTimeout(() => state.finish("hard_timeout"), config.maxMs);

    try {
      const memory = readProductMemory(userId, name);
      const session = openRealtimeSession({
        opening: memory.then((known) => openingNote(known, userId)),
        vocabulary: memory.then(productWords),
        instructions: memory.then((known) => {
          state.record.memory = known;
          return NormalConversationPrompt + describeMemory(known);
        }),
        createResponse: false,
        interruptResponse: false,
        tools: [startFaceScanTool, recommendProductsTool, createRoutineTool, noteProductTool, stayQuietTool, requestEndConfirmationTool, endConversationTool],
        onEvent: (event) => {
          eventQueue = eventQueue.then(() => (ended ? undefined : handleRealtimeEvent(event, state)));
          return eventQueue;
        },
        onEventError: (error, event) => {
          logger.error("Normal conversation event failed", { userId, eventType: event?.type, error: error.message });
          if (state.manager) {
            logFallback("face scan event could not be processed", {
              trigger: "A Realtime transcript event could not be saved during the face scan conversation.",
              action: "End the active session, flush transcripts already saved, and call /api/analyze for the saved image.",
              userHears: "Noyela says it cannot continue talking, but it will still prepare the report.",
            });
            void state.manager.end("transcript_error", {
              clientMessage: "I can’t continue the face conversation right now, but I’ll still prepare your scan report.",
            });
          } else state.finish("realtime_event_error");
        },
        onSocketError: (error) => {
          if (!ended && !state.manager?.ended) {
            logger.error("Normal conversation Realtime socket failed", { userId, error: error.message });
            if (state.manager) {
              logFallback("Realtime socket failed during face scan", {
                trigger: "The OpenAI Realtime socket failed after a live face scan began.",
                action: "Close both sockets, flush saved transcripts, and call /api/analyze for the saved image.",
                userHears: "Noyela says it cannot continue talking, but it will still prepare the scan report.",
              });
              void state.manager.end("realtime_socket_error", {
                clientMessage: "I can’t continue talking right now, but I’ll still prepare your scan report.",
              });
            } else {
              logFallback("normal conversation Realtime session failed", {
                trigger: "The OpenAI Realtime socket failed during normal conversation.",
                action: "Close the normal conversation sockets without starting a report.",
                userHears: "Noyela says it cannot continue the conversation right now.",
              });
              send(client, { type: "message", text: "I can’t continue the conversation right now. Please try again." });
              state.finish("realtime_error");
            }
          }
        },
      });
      realtimeSocket = session.socket;
      state.realtimeSocket = realtimeSocket;
      session.ready.then(() => allowed).then(() => {
        if (ended) return;
        touch();
        send(client, { type: "status", status: "talking", audioFormat: "pcm16-24000-mono" });
      }).catch((error) => {
        if (ended) return;
        logFallback("normal conversation failed to open", {
          trigger: "The OpenAI Realtime session did not become ready.",
          action: "Close the normal conversation sockets; do not start a scan or report.",
          userHears: "Noyela says it cannot start the conversation right now.",
        });
        send(client, { type: "message", text: "I can’t start the conversation right now. Please try again." });
        logger.error("Normal conversation failed to open", { userId, error: error.message });
        state.finish("realtime_open_failed");
      });
      client.on("message", (raw) => {
        void handleClientMessage(raw, { client, realtimeSocket, touch, ended: () => ended, state }).catch((error) => {
          logger.error("Normal conversation client message failed", { userId, error: error.message });
          if (state.manager) void state.manager.end("client_message_error");
          else state.finish("client_message_error");
        });
      });
      client.on("close", () => {
        void state.record.finish();
        clearTimeout(state.idleTimer);
        if (state.manager) void state.manager.end("client_disconnected");
        else state.finish("client_disconnected");
      });
      client.on("error", (error) => {
        logger.warn("Normal conversation client socket error", { userId, error: error.message });
        if (state.manager) void state.manager.end("client_disconnected");
        else state.finish("client_disconnected");
      });
    } catch (error) {
      logger.error("Normal conversation initialization failed", { userId, error: error.message });
      state.finish("initialization_error");
    }
  });
}
