import WebSocket from "ws";

import { config } from "../config/env.js";

// Without these, "shampoo" was heard as "channel" and "Champier".
const VOCABULARY = "Talk about skin, hair and grooming. Words that come up: Noyela, shampoo, conditioner, sunscreen, moisturiser, serum, cleanser, face wash, night cream, retinol, niacinamide, vitamin C, salicylic acid, minoxidil, dandruff, dark circles, under eyes, pigmentation, pimples, oily, dry, itchy scalp, routine.";
const READY_TIMEOUT_MS = 30_000;

export const endConversationTool = {
  type: "function",
  name: "end_conversation",
  description: "End the current conversation after saying a short farewell.",
  parameters: { type: "object", properties: {}, required: [] },
};
export const requestEndConfirmationTool = {
  type: "function",
  name: "request_end_confirmation",
  description: "Ask the user to explicitly confirm ending the active face scan conversation and preparing the report.",
  parameters: { type: "object", properties: {}, required: [] },
};

// Errors caused by racing client actions (cancel/truncate/response.create after
// a response already ended). They must not end the conversation.
const BENIGN_ERROR_CODES = new Set([
  "response_cancel_not_active",
  "item_truncate_invalid_item_id",
  "item_truncate_invalid_content_index",
  "item_truncate_invalid_audio_end_ms",
  "conversation_already_has_active_response",
  "input_audio_buffer_commit_empty",
  "item_delete_invalid_item_id",
]);
const BENIGN_ERROR_TEXT = /no active response|already has an active response|cancellation failed|audio_end_ms|already shorter than|item with id .* not found|buffer too small/i;

export function isBenignRealtimeError(error) {
  if (!error) return false;
  return BENIGN_ERROR_CODES.has(error.code) || BENIGN_ERROR_TEXT.test(String(error.message ?? ""));
}

function sendEvent(socket, event) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event));
}

export function openRealtimeSession({
  images = [],
  instructions,
  vocabulary = null, // promise of extra words to expect, such as the user's products
  opening = null, // promise of a note for the first reply, or null
  tools = [requestEndConfirmationTool, endConversationTool],
  createResponse = true,
  interruptResponse = true,
  onEvent,
  onSocketError,
  onEventError,
}) {
  const url = new URL("wss://api.openai.com/v1/realtime");
  url.searchParams.set("model", config.realtimeModel);
  const socket = new WebSocket(url, {
    headers: { Authorization: `Bearer ${config.openaiApiKey}` },
    perMessageDeflate: false,
  });

  let settled = false;
  let configuring = false;
  let initialized = false;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const rejectBeforeReady = (error) => {
    if (settled) return;
    settled = true;
    clearTimeout(readyTimer);
    rejectReady(error);
  };
  const readyTimer = setTimeout(() => {
    rejectBeforeReady(new Error("OpenAI Realtime session did not become ready in time."));
    socket.close(1011, "session setup timeout");
  }, READY_TIMEOUT_MS);

  socket.on("message", (raw) => {
    let event;
    try {
      event = JSON.parse(raw.toString());
    } catch (error) {
      onSocketError(new Error("OpenAI Realtime returned malformed JSON.", { cause: error }));
      return;
    }

    Promise.resolve().then(() => onEvent(event)).catch((error) => onEventError(error, event));

    if (event.type === "session.created" && !configuring) {
      configuring = true;
      // instructions may be a promise that never rejects, such as a prompt with the user's history.
      Promise.all([instructions, vocabulary]).then(([text, extra]) => sendEvent(socket, {
        type: "session.update",
        session: {
          type: "realtime",
          model: config.realtimeModel,
          instructions: text,
          output_modalities: ["audio"],
          audio: {
            input: {
              format: { type: "audio/pcm", rate: 24000 },
              // Users are in India; without this, short phrases came back as Turkish or Spanish.
              transcription: { model: "gpt-transcribe", languages: ["en", "hi"], prompt: `${VOCABULARY}${extra ? ` ${extra}` : ""}` },
              noise_reduction: config.noiseReduction,
              turn_detection: {
                type: "server_vad",
                create_response: createResponse,
                interrupt_response: interruptResponse,
                threshold: config.vadThreshold,
                silence_duration_ms: config.vadSilenceDurationMs,
                prefix_padding_ms: config.vadPrefixPaddingMs,
              },
            },
            output: {
              format: { type: "audio/pcm", rate: 24000 },
              voice: config.realtimeVoice,
            },
          },
          tools,
          tool_choice: "auto",
          truncation: "auto",
        },
      }));
      return;
    }

    if (event.type === "session.updated" && configuring && !initialized) {
      initialized = true;
      if (images.length > 0) {
        const content = [];
        for (const image of images) {
          content.push({ type: "input_text", text: `${image.view} view` });
          content.push({
            type: "input_image",
            image_url: `data:${image.mime_type};base64,${image.image_data.toString("base64")}`,
          });
        }
        sendEvent(socket, {
          type: "conversation.item.create",
          item: { type: "message", role: "user", content },
        });
      }
      Promise.resolve(opening).then((note) => {
        if (note) {
          sendEvent(socket, {
            type: "conversation.item.create",
            item: { type: "message", role: "system", content: [{ type: "input_text", text: note }] },
          });
        }
        sendEvent(socket, { type: "response.create", response: { output_modalities: ["audio"] } });
      });
      settled = true;
      clearTimeout(readyTimer);
      resolveReady();
      return;
    }

    if (event.type === "error") {
      const error = new Error(event.error?.message ?? "OpenAI Realtime returned an error.");
      const contextLimit = /context|token.*limit|limit.*token/i.test(`${event.error?.code ?? ""} ${error.message}`);
      if (!settled) rejectBeforeReady(error);
      else if (!contextLimit && !isBenignRealtimeError(event.error)) onSocketError(error, event);
    }
  });

  socket.on("error", (error) => {
    if (!settled) rejectBeforeReady(error);
    else onSocketError(error);
  });
  socket.on("close", (code, reason) => {
    if (!settled) {
      rejectBeforeReady(new Error(`OpenAI Realtime closed before readiness (${code}): ${reason.toString()}`));
    }
  });

  return { socket, ready };
}
