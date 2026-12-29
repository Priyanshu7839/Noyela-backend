import { randomUUID } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";

import { getPool } from "../db/pool.js";
import { ConversationRecord } from "../services/conversationRecord.js";
import { ConversationManager } from "../services/conversationManager.js";
import { EndConfirmationGate, endConfirmationQuestion } from "../services/endConfirmationGate.js";
import { downloadScanImage } from "../services/objectStorage.js";
import { runProductTool } from "../services/productCatalog.js";
import { noteProductTool, recommendProductsTool } from "../services/productRecommender.js";
import { endConversationTool, openRealtimeSession, requestEndConfirmationTool } from "../services/realtimeSession.js";
import { NormalConversationPrompt } from "../prompts/normalConversationPrompt.js";
import { triggerReport } from "../services/reportTrigger.js";
import { transcriptStore } from "../services/transcriptStore.js";
import { describeMemory, readProductMemory } from "../services/userProducts.js";
import { createRoutineTool } from "../services/routineBuilder.js";
import { logFallback } from "../utils/fallbacks.js";
import { logger } from "../utils/logger.js";
import { trackMirror } from "../services/mirrors.js";
import { authorizeUpgrade } from "./socketUser.js";

const MAX_AUDIO_BYTES = 15 * 1024 * 1024;
const activeScans = new Set();
const scanPath = /^\/api\/scans\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/conversation$/i;

function send(client, payload) {
  if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(payload));
}

function rejectUpgrade(socket, status, message) {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n${message}`); // end, so the reason still arrives
}

async function readScan(scanId, userId) {
  const result = await getPool().query(
    `SELECT s.status, i.view, i.mime_type, i.object_key
     FROM scans s LEFT JOIN scan_images i ON i.scan_id = s.id
       AND i.view = 'front'
     WHERE s.id = $1 AND s.user_id = $2
     LIMIT 1`,
    [scanId, userId],
  );
  if (result.rowCount === 0) return null;
  const images = [];
  if (result.rows[0].object_key) {
    const stored = await downloadScanImage(result.rows[0].object_key);
    images.push({
      view: result.rows[0].view,
      mime_type: result.rows[0].mime_type ?? stored.mimeType,
      image_data: stored.data,
    });
  }
  return { status: result.rows[0].status, images };
}

function emitTranscriptDelta(client, role, itemKey, delta, final = false) {
  send(client, final
    ? { type: "transcript", role, itemId: itemKey, text: delta, final: true }
    : { type: "transcript_delta", role, itemId: itemKey, delta });
}

async function handleRealtimeEvent(event, { scanId, client, manager, contextUsage, endGate, realtimeSocket, endControl, record }) {
  if (event.type === "response.output_audio.delta") {
    if (manager.staleResponseIds.has(event.response_id)) return;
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

  if (event.type === "conversation.item.input_audio_transcription.delta") {
    const itemKey = event.item_id;
    await transcriptStore.append(scanId, itemKey, "user", event.delta);
    emitTranscriptDelta(client, "user", itemKey, event.delta);
    return;
  }

  if (event.type === "conversation.item.input_audio_transcription.completed") {
    endGate.observeUserText(event.transcript);
    await transcriptStore.replace(scanId, event.item_id, "user", event.transcript);
    record.addMessage(event.item_id, "user", event.transcript);
    emitTranscriptDelta(client, "user", event.item_id, event.transcript, true);
    return;
  }

  if (event.type === "response.output_audio_transcript.delta") {
    const itemKey = event.item_id ?? `${event.response_id}:${event.output_index}:${event.content_index}`;
    await transcriptStore.append(scanId, itemKey, "assistant", event.delta);
    emitTranscriptDelta(client, "assistant", itemKey, event.delta);
    return;
  }

  if (event.type === "response.output_audio_transcript.done") {
    const itemKey = event.item_id ?? `${event.response_id}:${event.output_index}:${event.content_index}`;
    await transcriptStore.replace(scanId, itemKey, "assistant", event.transcript);
    record.addMessage(itemKey, "assistant", event.transcript);
    emitTranscriptDelta(client, "assistant", itemKey, event.transcript, true);
    return;
  }

  if (event.type === "input_audio_buffer.speech_started") {
    if (manager.activeResponseIds.size > 0) {
      for (const responseId of manager.activeResponseIds) manager.staleResponseIds.add(responseId);
      manager.activeResponseIds.clear();
      send(client, { type: "audio.clear" });
    }
    send(client, { type: "speech_started", itemId: event.item_id });
    return;
  }

  if (event.type === "response.created" && event.response?.id) {
    if (!manager.staleResponseIds.has(event.response.id)) manager.activeResponseIds.add(event.response.id);
    return;
  }

  if (event.type === "response.function_call_arguments.done" && ["recommend_products", "note_product", "create_routine"].includes(event.name)) {
    endControl.pendingToolOutput = { callId: event.call_id, output: await runProductTool(event.name, event.arguments, record) };
    return;
  }

  if (event.type === "response.function_call_arguments.done" && event.name === "end_conversation") {
    if (endGate.consume()) {
      endControl.pendingEnd = true;
    } else {
      endGate.request();
      endControl.pendingToolOutput = {
        callId: event.call_id,
        output: {
          status: "not_confirmed",
            message: `Do not end the conversation. Ask for explicit confirmation: ${endConfirmationQuestion(endGate.confirmations)}`,
        },
      };
    }
    return;
  }

  if (event.type === "response.function_call_arguments.done" && event.name === "request_end_confirmation") {
    endGate.request();
    endControl.pendingToolOutput = {
      callId: event.call_id,
      output: {
        status: "confirmation_required",
        message: `Ask the user this exact question and wait for a clear yes or no: ${endConfirmationQuestion(endGate.confirmations)}`,
      },
    };
    return;
  }

  if (event.type === "conversation.item.deleted") {
    logFallback("Realtime context item removed", {
      trigger: "Realtime emitted conversation.item.deleted and this backend did not request an item deletion.",
      action: "Record the context change and continue the live session with the model's remaining context.",
      userHears: "No warning is spoken; the conversation continues.",
    });
    send(client, { type: "context_updated" });
    return;
  }

  if (event.type === "error") {
    const errorText = `${event.error?.code ?? ""} ${event.error?.message ?? ""}`;
    if (/context|token.*limit|limit.*token/i.test(errorText)) {
      logFallback("Realtime context limit event", {
        trigger: "OpenAI reported a Realtime context or token limit event.",
        action: "Log the context event and keep the session open for further turns.",
        userHears: "No warning is spoken; the conversation can continue.",
      });
      send(client, { type: "context_updated" });
      return;
    }
    logger.warn("OpenAI Realtime error event", { scanId, code: event.error?.code });
    return;
  }

  if (event.type === "response.done" && event.response?.id) {
    manager.activeResponseIds.delete(event.response.id);
    manager.staleResponseIds.delete(event.response.id);
  }

  if (event.type === "response.done" && event.response?.usage?.input_tokens) {
    const inputTokens = event.response.usage.input_tokens;
    if (contextUsage.lastInputTokens !== null && inputTokens < contextUsage.lastInputTokens) {
      logFallback("Realtime context window truncated", {
        trigger: "Realtime input token usage decreased from the previous completed response, indicating older conversation context was dropped.",
        action: "Record the truncation and continue the conversation with the remaining context.",
        userHears: "No warning is spoken; the conversation continues.",
      });
      send(client, { type: "context_updated" });
    }
    contextUsage.lastInputTokens = inputTokens;
    send(client, { type: "usage", inputTokens });
  }

  if (event.type === "response.done") {
    send(client, { type: "response_done", responseId: event.response?.id });
    if (endControl.pendingToolOutput) {
      const pending = endControl.pendingToolOutput;
      endControl.pendingToolOutput = null;
      realtimeSocket.send(JSON.stringify({
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: pending.callId, output: JSON.stringify(pending.output) },
      }));
      realtimeSocket.send(JSON.stringify({ type: "response.create", response: { output_modalities: ["audio"] } }));
    }
    if (endControl.pendingEnd) {
      endControl.pendingEnd = false;
      void manager.end("model_end");
    }
  }
}

async function onClientMessage(raw, { scanId, client, realtimeSocket, manager, isReady, endGate, record }) {
  let message;
  try {
    message = JSON.parse(raw.toString());
  } catch {
    return send(client, { type: "error", message: "Send a JSON protocol message." });
  }

  if (!isReady()) return send(client, { type: "error", message: "Realtime session is not ready yet." });

  if (message.type === "audio.append") {
    if (typeof message.audio !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(message.audio)) {
      return send(client, { type: "error", message: "audio must be base64 PCM16 data." });
    }
    const audioBytes = Buffer.from(message.audio, "base64");
    if (audioBytes.length === 0 || audioBytes.length > MAX_AUDIO_BYTES) {
      return send(client, { type: "error", message: "Audio chunks must contain between 1 byte and 15 MiB." });
    }
    manager.touch();
    realtimeSocket.send(JSON.stringify({ type: "input_audio_buffer.append", audio: message.audio }));
    return;
  }

  if (message.type === "audio.commit") {
    manager.touch();
    realtimeSocket.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
    return;
  }

  if (message.type === "text.input") {
    if (typeof message.text !== "string" || !message.text.trim()) {
      return send(client, { type: "error", message: "text must be a non-empty string." });
    }
    const itemKey = `client-${randomUUID()}`;
    endGate.observeUserText(message.text);
    manager.touch();
    record.addMessage(itemKey, "user", message.text);
    try {
      await transcriptStore.replace(scanId, itemKey, "user", message.text);
    } catch (error) {
      logger.error("Could not save user transcript", { scanId, error: error.message });
      return manager.end("transcript_error", {
        clientMessage: "I can’t save this conversation right now. I’ll still prepare the scan report.",
      });
    }
    realtimeSocket.send(JSON.stringify({
      type: "conversation.item.create",
      item: { type: "message", role: "user", content: [{ type: "input_text", text: message.text }] },
    }));
    realtimeSocket.send(JSON.stringify({ type: "response.create", response: { output_modalities: ["audio"] } }));
    emitTranscriptDelta(client, "user", itemKey, message.text, true);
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

export function registerConversationSocket(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 21 * 1024 * 1024 });

  server.on("upgrade", async (request, socket, head) => {
    const url = new URL(request.url, "http://localhost");
    const pathname = url.pathname;
    if (!pathname.startsWith("/api/scans/")) return;
    const match = pathname.match(scanPath);
    if (!match) return rejectUpgrade(socket, "404 Not Found", "Unknown conversation socket path.");
    const found = await authorizeUpgrade(request, socket, url.searchParams.get("userId"), rejectUpgrade);
    if (!found) return;
    const scanId = match[1];
    wss.handleUpgrade(request, socket, head, (client) => {
      if (found.mirrorId) trackMirror(found.mirrorId, client);
      if (client.readyState === WebSocket.OPEN) wss.emit("connection", client, request, { scanId, userId: found.userId, name: found.name });
    });
  });

  wss.on("connection", async (client, _request, { scanId, userId, name }) => {
    if (activeScans.has(scanId)) {
      send(client, { type: "error", message: "A conversation is already active for this scan." });
      return client.close(1008, "scan already active");
    }
    activeScans.add(scanId);

    let manager;
    try {
      const scan = await readScan(scanId, userId);
      if (!scan || scan.status !== "talking" || scan.images.length !== 1) {
        client.close(4404, "scan is missing, incomplete, or no longer active");
        activeScans.delete(scanId);
        return;
      }
      if (client.readyState !== WebSocket.OPEN) {
        activeScans.delete(scanId);
        return;
      }

      manager = new ConversationManager({
        scanId,
        clientSocket: client,
        makeReport: (id) => triggerReport(id, server.address().port),
        onFinished: (id) => activeScans.delete(id),
      });
      manager.startHardTimer();

      let ready = false;
      const contextUsage = { lastInputTokens: null };
      const endGate = new EndConfirmationGate();
      const endControl = { pendingToolOutput: null, pendingEnd: false };
      let eventQueue = Promise.resolve();
      manager.activeResponseIds = new Set();
      manager.staleResponseIds = new Set();
      const record = new ConversationRecord(userId, scanId);
      const session = openRealtimeSession({
        images: scan.images,
        instructions: readProductMemory(userId, name).then((memory) => {
          record.memory = memory;
          return NormalConversationPrompt + describeMemory(memory);
        }),
        tools: [recommendProductsTool, createRoutineTool, noteProductTool, requestEndConfirmationTool, endConversationTool],
        onEvent: (event) => {
          eventQueue = eventQueue.then(() => handleRealtimeEvent(event, {
            scanId,
            client,
            manager,
            contextUsage,
            endGate,
            realtimeSocket: session.socket,
            endControl,
            record,
          }));
          return eventQueue;
        },
        onEventError: (error) => {
          logFallback("transcript persistence failed during conversation", {
            trigger: "A Realtime transcript event could not be written to Postgres.",
            action: "End the session, flush previously saved transcript entries, and continue report generation.",
            userHears: "I can’t save this conversation right now. I’ll still prepare the scan report.",
          });
          logger.error("Realtime event could not be persisted", { scanId, error: error.message });
          void manager.end("transcript_error", {
            clientMessage: "I can’t save this conversation right now. I’ll still prepare the scan report.",
          });
        },
        onSocketError: (error) => {
          logger.error("OpenAI Realtime socket error", { scanId, error: error.message });
          if (ready) {
            void manager.end("realtime_socket_error", {
              clientMessage: "I can’t continue talking right now, but I’ll still prepare your scan report.",
            });
          }
        },
      });
      manager.setRealtimeSocket(session.socket);

      session.ready.then(() => {
        if (manager.ended) return;
        ready = true;
        manager.activateIdleTimer();
        send(client, { type: "status", status: "talking", audioFormat: "pcm16-24000-mono" });
        logger.info("Realtime conversation ready", { scanId });
      }).catch((error) => {
        if (manager.ended) return;
        logFallback("OpenAI Realtime session failed to open", {
          trigger: "The OpenAI Realtime socket or session setup failed before the conversation became ready.",
          action: "Tell the client Noyela cannot talk now, then close both sockets and run /api/analyze.",
          userHears: "I can’t talk right now, but I’ll still prepare your scan report.",
        });
        logger.error("OpenAI Realtime session failed to open", { scanId, error: error.message });
        void manager.end("realtime_open_failed", {
          clientMessage: "I can’t talk right now, but I’ll still prepare your scan report.",
        });
      });

      client.on("message", (raw) => {
        void onClientMessage(raw, {
          scanId,
          client,
          realtimeSocket: session.socket,
          manager,
          isReady: () => ready && !manager.ended,
          endGate,
          record,
        }).catch((error) => {
          logger.error("Conversation client event failed", { scanId, error: error.message });
          void manager.end("client_event_error");
        });
      });
      client.on("close", () => {
        void record.finish();
        if (!manager.ended) void manager.end("client_disconnected");
      });
      client.on("error", (error) => {
        logger.warn("Conversation client socket error", { scanId, error: error.message });
        if (!manager.ended) void manager.end("client_disconnected");
      });
    } catch (error) {
      logger.error("Conversation socket initialization failed", { scanId, error: error.message });
      if (manager) void manager.end("conversation_setup_error");
      else {
        activeScans.delete(scanId);
        client.close(1011, "conversation setup failed");
      }
    }
  });
}
