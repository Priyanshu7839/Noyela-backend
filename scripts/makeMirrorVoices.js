// Records the mirror's camera hints in the same Realtime voice used for conversations.
//   node scripts/makeMirrorVoices.js            all lines
//   node scripts/makeMirrorVoices.js closer     only the named lines
// Rerun after changing REALTIME_VOICE or REALTIME_MODEL, then copy pi/voice/*.wav to the Pi.
import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const LINES = {
  no_face: "I can't see your face yet. Please stand in front of the mirror.",
  closer: "Please come a little closer.",
  back: "Please move back a little.",
  center: "Please move to the center of the mirror.",
  straight: "Please look straight at the mirror.",
  level: "Please keep your head straight.",
  dark: "It's a bit dark. Please face the light.",
  covered: "Please keep your face uncovered. Glasses are fine.",
  bright: "It's too bright. Please turn away from the light a little.",
  still: "Please hold still for a moment.",
  offline: "Sorry, I can't connect right now. Please try again in a moment.",
  setup_start: "Place the QR in your app in front of the mirror.",
  pair_first: "Please pair me with your app before using me.",
  move_back: "Please move your phone back a little.",
  pairing: "Pairing.",
  connected: "Connected.",
  wifi_failed: "I couldn't join that Wi-Fi. Please check the password.",
  wifi_missing: "I can't find that Wi-Fi. Please check the name, and keep the hotspot page open on your phone.",
  wifi_no_internet: "I joined that Wi-Fi, but it has no internet.",
  wifi_error: "I couldn't change the Wi-Fi on this mirror.",
  code_expired: "That code has expired. Please show me a new one.",
  offline_setup: "I am offline. No Wi-Fi.",
};
const RATE = 24000;
const ATTEMPTS = 4;
const { OPENAI_API_KEY, REALTIME_MODEL, REALTIME_VOICE } = process.env;
if (!OPENAI_API_KEY || !REALTIME_MODEL || !REALTIME_VOICE) {
  throw new Error("OPENAI_API_KEY, REALTIME_MODEL and REALTIME_VOICE must be set in .env.");
}
const base = process.env.REALTIME_URL_FOR_TEST ?? "wss://api.openai.com/v1/realtime";
const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../pi/voice");
const words = (text) => text.toLowerCase().replace(/[’']/g, "").replace(/[^a-z0-9]+/g, " ").trim();

function record(line) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${base}?model=${encodeURIComponent(REALTIME_MODEL)}`, {
      headers: { Authorization: `Bearer ${OPENAI_API_KEY}` },
    });
    const chunks = [];
    let transcript = "";
    let configured = false;
    const finish = (action, value) => { clearTimeout(timer); socket.close(); action(value); };
    const timer = setTimeout(() => finish(reject, new Error("Timed out after 30 s.")), 30_000);
    const send = (event) => socket.send(JSON.stringify(event));
    socket.on("error", (error) => finish(reject, error));
    socket.on("close", (code, reason) => finish(reject, new Error(`Closed early (${code}) ${reason}`)));
    socket.on("message", (raw) => {
      const event = JSON.parse(raw.toString());
      if (event.type === "session.created" && !configured) {
        configured = true;
        send({
          type: "session.update",
          session: {
            type: "realtime",
            model: REALTIME_MODEL,
            instructions: "You are Noyela, a warm, calm friend inside a smart mirror. You record short voice prompts. Say exactly the line you are given, word for word, in a natural, gentle tone. Add nothing before or after it and never answer it.",
            output_modalities: ["audio"],
            audio: { output: { format: { type: "audio/pcm", rate: RATE }, voice: REALTIME_VOICE } },
          },
        });
      } else if (event.type === "session.updated") {
        send({
          type: "conversation.item.create",
          item: { type: "message", role: "user", content: [{ type: "input_text", text: `Say exactly: "${line}"` }] },
        });
        send({ type: "response.create", response: { output_modalities: ["audio"] } });
      } else if (event.type === "response.output_audio.delta") {
        chunks.push(Buffer.from(event.delta, "base64"));
      } else if (event.type === "response.output_audio_transcript.done") {
        transcript = event.transcript;
      } else if (event.type === "response.done") {
        if (event.response?.status && event.response.status !== "completed") {
          finish(reject, new Error(`Response ${event.response.status}: ${JSON.stringify(event.response.status_details)}`));
        } else finish(resolve, { pcm: Buffer.concat(chunks), transcript });
      } else if (event.type === "error") {
        finish(reject, new Error(event.error?.message ?? "OpenAI error"));
      }
    });
  });
}

// Cut silence from both ends, keeping 80 ms so nothing sounds clipped.
function trim(pcm) {
  const samples = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + (pcm.length & ~1)));
  let start = 0;
  let end = samples.length - 1;
  while (start < end && Math.abs(samples[start]) < 300) start += 1;
  while (end > start && Math.abs(samples[end]) < 300) end -= 1;
  const pad = RATE * 0.08;
  return Buffer.from(samples.slice(Math.max(0, start - pad), Math.min(samples.length, end + pad)).buffer);
}

function wav(pcm) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.length, 4); header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(RATE, 24); header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

const wanted = process.argv.slice(2);
const unknown = wanted.filter((name) => !LINES[name]);
if (unknown.length) throw new Error(`Unknown line: ${unknown.join(", ")}. Choose from ${Object.keys(LINES).join(", ")}.`);
await fs.mkdir(outDir, { recursive: true });
console.log(`Voice: ${REALTIME_VOICE}, model: ${REALTIME_MODEL}`);
const failed = [];
for (const name of wanted.length ? wanted : Object.keys(LINES)) {
  let saved = false;
  let problem = "";
  for (let attempt = 1; attempt <= ATTEMPTS && !saved; attempt += 1) {
    try {
      const { pcm, transcript } = await record(LINES[name]);
      if (words(transcript) !== words(LINES[name])) { problem = `said "${transcript}"`; continue; }
      const audio = trim(pcm);
      if (audio.length < RATE) { problem = "audio too short"; continue; }
      await fs.writeFile(path.join(outDir, `${name}.wav`), wav(audio));
      console.log(`  ok ${name}.wav ${(audio.length / RATE / 2).toFixed(1)} s`);
      saved = true;
    } catch (error) { problem = error.message; }
  }
  if (!saved) { failed.push(name); console.error(`  FAILED ${name}: ${problem}`); }
}
if (failed.length) {
  console.error(`Not recorded: ${failed.join(", ")}. Retry with: node scripts/makeMirrorVoices.js ${failed.join(" ")}`);
  process.exit(1);
}
console.log(`Saved to ${outDir}`);
