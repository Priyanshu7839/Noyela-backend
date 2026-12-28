import WebSocket from "ws";

import { config } from "../config/env.js";
import { logFallback } from "../utils/fallbacks.js";
import { logger } from "../utils/logger.js";
import { transcriptStore } from "./transcriptStore.js";

function send(socket, payload) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
}

function close(socket, code, reason) {
  if (socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING) {
    socket.close(code, reason);
  }
}

export class ConversationManager {
  constructor({ scanId, clientSocket, makeReport, onFinished, timeoutsEnabled = true }) {
    this.scanId = scanId;
    this.clientSocket = clientSocket;
    this.makeReport = makeReport;
    this.onFinished = onFinished;
    this.timeoutsEnabled = timeoutsEnabled;
    this.realtimeSocket = null;
    this.ended = false;
    this.idleTimer = null;
    this.hardTimer = null;
    this.endPromise = null;
  }

  setRealtimeSocket(socket) {
    this.realtimeSocket = socket;
  }

  startHardTimer() {
    if (!this.timeoutsEnabled) return;
    this.hardTimer = setTimeout(() => this.end("hard_timeout"), config.maxMs);
  }

  activateIdleTimer() { this.touch(); }

  touch() {
    if (this.ended || !this.timeoutsEnabled) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.end("idle_timeout"), config.idleMs);
  }

  end(reason, { clientMessage } = {}) {
    if (!this.timeoutsEnabled && ["idle_timeout", "hard_timeout"].includes(reason)) {
      logger.info("Ignored timeout end request for a confirmation-gated conversation", { scanId: this.scanId, reason });
      return Promise.resolve();
    }
    if (this.endPromise) return this.endPromise;
    this.ended = true;
    clearTimeout(this.idleTimer);
    clearTimeout(this.hardTimer);

    if (clientMessage) send(this.clientSocket, { type: "message", text: clientMessage });
    if (reason === "client_disconnected") {
      logFallback("client disconnected during conversation", {
        trigger: "The client WebSocket closed before the conversation ended normally.",
        action: "Close the Realtime socket, flush saved transcripts, and generate the report.",
        userHears: "The disconnected client hears no further audio; the report is still generated.",
      });
    }

    send(this.clientSocket, { type: "status", status: "report_pending", reason });
    close(this.clientSocket, 1000, `conversation ended: ${reason}`.slice(0, 120));
    close(this.realtimeSocket, 1000, `conversation ended: ${reason}`.slice(0, 120));

    this.endPromise = (async () => {
      try {
        await transcriptStore.flush(this.scanId);
      } catch (error) {
        logFallback("transcript flush failed", {
          trigger: "Pending transcript writes failed while the conversation was ending.",
          action: "Continue report generation using the transcript rows already saved.",
          userHears: "No further speech; the report continues from the saved face images.",
        });
        logger.error("Transcript flush failed", { scanId: this.scanId, error: error.message });
      }

      try {
        await this.makeReport(this.scanId);
      } catch (error) {
        logger.error("Report trigger failed", { scanId: this.scanId, error: error.message });
      } finally {
        this.onFinished(this.scanId);
      }
    })();

    return this.endPromise;
  }
}
