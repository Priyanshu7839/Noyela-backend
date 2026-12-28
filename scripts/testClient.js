import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const DEFAULT_BASE_URL = "http://127.0.0.1:8002";
const DEFAULT_WAIT_MS = 15 * 60 * 1000;
const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));

function usage() {
  console.log(`Usage:
  node scripts/testClient.js --user-id <uuid> --front <image> [options]

Options:
  --base-url <url>        Backend base URL (default: ${DEFAULT_BASE_URL})
  --text <message>        First user turn
  --drop-after-ready      Simulate a client disconnect after the socket is ready
  --output <file>         WAV output path (default: scripts/reply-<scanId>.wav)
  --wait-ms <number>      Maximum wait for final scan status (default: ${DEFAULT_WAIT_MS})
  --help                  Show this help`);
}

function parseArgs(argv) {
  const options = {
    baseUrl: DEFAULT_BASE_URL,
    text: "How does my face look?",
    dropAfterReady: false,
    waitMs: DEFAULT_WAIT_MS,
  };
  const values = new Map([
    ["--front", "front"],
    ["--user-id", "userId"],
    ["--base-url", "baseUrl"],
    ["--text", "text"],
    ["--output", "output"],
    ["--wait-ms", "waitMs"],
  ]);

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--help") {
      usage();
      process.exit(0);
    }
    if (flag === "--drop-after-ready") {
      options.dropAfterReady = true;
      continue;
    }
    const key = values.get(flag);
    if (!key) throw new Error(`Unknown option: ${flag}`);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value.`);
    options[key] = key === "waitMs" ? Number(value) : value;
    index += 1;
  }

  if (!options.front) throw new Error("Missing --front image path.");
  if (!options.userId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(options.userId)) {
    throw new Error("A valid --user-id is required.");
  }
  if (!Number.isSafeInteger(options.waitMs) || options.waitMs <= 0) {
    throw new Error("--wait-ms must be a positive integer.");
  }
  if (!options.dropAfterReady && !options.text.trim()) {
    throw new Error("--text cannot be empty.");
  }
  return options;
}

function contentType(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".png") return "image/png";
  if ([".jpg", ".jpeg"].includes(extension)) return "image/jpeg";
  throw new Error(`${filePath} must end in .png, .jpg, or .jpeg.`);
}

async function uploadScan(baseUrl, userId, filePath) {
  const form = new FormData();
  const data = await fs.readFile(filePath);
  const mimeType = contentType(filePath);
  const name = `front${path.extname(filePath).toLowerCase()}`;
  form.append("images", new Blob([data], { type: mimeType }), name);
  form.append("userId", userId);

  const response = await fetch(new URL("/api/scans", baseUrl), { method: "POST", body: form });
  const body = await response.json();
  if (response.status !== 201 || !body.scanId || !body.wsPath) {
    throw new Error(`Scan upload failed (${response.status}): ${JSON.stringify(body)}`);
  }
  return body;
}

function connectSocket(baseUrl, wsPath, onMessage) {
  const url = new URL(wsPath, baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url);
  socket.on("message", (raw) => {
    let event;
    try {
      event = JSON.parse(raw.toString());
    } catch {
      console.error("Received non-JSON socket data.");
      return;
    }
    onMessage(event);
  });
  return socket;
}

function writeWavHeader(audioLength) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + audioLength, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(audioLength, 40);
  return header;
}

async function pollStatus(baseUrl, scanId, userId, waitMs) {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const response = await fetch(new URL(`/api/scans/${scanId}?userId=${encodeURIComponent(userId)}`, baseUrl));
    const body = await response.json();
    if (!response.ok) throw new Error(`Status lookup failed (${response.status}): ${JSON.stringify(body)}`);
    console.log("Scan status:", JSON.stringify({ scanId: body.scanId, status: body.status, reportSaved: Boolean(body.report) }));
    if (["ready", "failed"].includes(body.status)) return body;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error(`Scan ${scanId} did not reach ready/failed status within ${waitMs} ms.`);
}

async function run(options) {
  if (!process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY is not configured in .env.");
  const baseUrl = options.baseUrl.replace(/\/$/, "");
  const { scanId, wsPath } = await uploadScan(baseUrl, options.userId, options.front);
  console.log(`Uploaded scan ${scanId}; connecting to ${wsPath}`);

  const audioChunks = [];
  let started = false;
  let goodbyeSent = false;
  let userTurnSent = false;
  let closed = false;
  let exitReason;
  const closedPromise = new Promise((resolve) => {
    const socket = connectSocket(baseUrl, wsPath, (event) => {
      if (event.type === "audio") {
        audioChunks.push(Buffer.from(event.audio, "base64"));
        return;
      }
      if (event.type === "transcript_delta") return;
      if (event.type === "transcript") {
        console.log("Transcript event:", JSON.stringify({ role: event.role, itemId: event.itemId, characters: event.text.length }));
      } else {
        console.log("Socket event:", JSON.stringify(event));
      }
      if (event.type === "response_done" && !options.dropAfterReady) {
        if (!userTurnSent) {
          userTurnSent = true;
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "text.input", text: options.text }));
          }
        } else if (!goodbyeSent) {
          goodbyeSent = true;
          exitReason = "test_turn_complete";
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "text.input", text: "That's all, goodbye." }));
          }
        }
      }
      if (event.type === "status" && event.status === "talking" && !started) {
        started = true;
        if (options.dropAfterReady) {
          exitReason = "simulated_client_drop";
          socket.terminate();
        }
      }
      if (event.type === "error") exitReason = event.message;
    });
    socket.on("open", () => console.log("Conversation socket connected."));
    socket.on("close", (code, reason) => {
      closed = true;
      console.log("Conversation socket closed:", JSON.stringify({ code, reason: reason.toString() }));
      resolve();
    });
    socket.on("error", (error) => {
      console.error("Conversation socket error:", error.message);
      if (!closed) {
        closed = true;
        resolve();
      }
    });
    setTimeout(() => {
      if (!closed) {
        exitReason = "socket_wait_timeout";
        socket.terminate();
        resolve();
      }
    }, options.waitMs).unref();
  });

  await closedPromise;
  if (audioChunks.length) {
    const audio = Buffer.concat(audioChunks);
    const output = options.output ?? path.join(scriptDirectory, `reply-${scanId}.wav`);
    await fs.writeFile(output, Buffer.concat([writeWavHeader(audio.length), audio]));
    console.log(`Saved ${audio.length} bytes of PCM audio in ${output}`);
  } else {
    console.log("No reply audio was received.");
  }
  console.log("Conversation end reason:", exitReason ?? "socket_closed");
  const finalStatus = await pollStatus(baseUrl, scanId, options.userId, options.waitMs);
  if (finalStatus.status !== "ready") process.exitCode = 1;
  if (!options.dropAfterReady && audioChunks.length === 0) {
    console.error("Expected assistant reply audio but received none.");
    process.exitCode = 1;
  }
}

try {
  await run(parseArgs(process.argv.slice(2)));
} catch (error) {
  console.error(error.message);
  usage();
  process.exitCode = 1;
}
