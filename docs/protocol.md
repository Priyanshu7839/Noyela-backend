# Conversation protocol

The scan endpoint returns a WebSocket path such as `/api/scans/{scanId}/conversation`. The client connects to that path after the scan upload succeeds. The OpenAI API key is used only by the backend.

## Who is connecting

The app logs in and sends `Authorization: Bearer <token>` with every request. A mirror sends `Authorization: Bearer <mirror key>` when it opens `/api/conversations/normal`. A mirror talks as its owner, or as `?userId=` when that user is a member of the mirror.

| Answer when opening the socket | Meaning |
| --- | --- |
| `401` | No key, or the mirror was removed. The mirror must be paired again. |
| `403` | That user does not use this mirror. |
| `503` | The key could not be checked. Try again later. |

When a mirror is removed, its open socket closes with code `1008` and reason `mirror revoked`.

A bare `userId` without a login or key works only while `ALLOW_INSECURE_USER_ID=1` is set, for local testing. Never set it on a public server.

### Accounts

| Request | Body | Answer |
| --- | --- | --- |
| `POST /api/auth/signup` | `name`, `email`, `password` (8 to 200 characters) | `201` `{ "token", "user": { "id", "name", "email" } }` |
| `POST /api/auth/login` | `email`, `password` | `200`, the same |
| `GET /api/auth/me` | | `200` `{ "user" }` |
| `POST /api/auth/logout` | | `204` |

A login lasts 30 days and is extended while it is used. Errors are `{ "success": false, "code", "message" }` with `code` one of `invalid_name`, `invalid_email`, `invalid_password`, `email_in_use`, `wrong_login`, `login_required`, `not_yours`, `too_many_requests`.

### Mirrors

| Request | By | Answer |
| --- | --- | --- |
| `POST /api/mirrors/pairing-codes` | app | `201` `{ "code", "expiresAt" }`, valid for 10 minutes |
| `POST /api/mirrors/claim` `{ "code", "key" }` | mirror | `200` `{ "mirrorId", "name" }` |
| `POST /api/mirrors/pairing-codes/status` `{ "code" }` | app | `200` `{ "status": "waiting" \| "expired" \| "connected", "mirror"? }` |
| `PATCH /api/mirrors/{id}` `{ "name" }` | app, owner only | `200` `{ "id", "name" }` |
| `GET /api/mirrors/me` | mirror | `200` `{ "mirrorId", "user": { "id", "name" } }`: the account this key belongs to |
| `GET /api/mirrors/me/photo` | mirror | The newest photo the user took with the phone. Its ID is the `ETag`; send it as `If-None-Match` to get `304` when nothing changed. `404` `no_photo` when there is none. |
| `GET /api/mirrors` | app | `200` `{ "mirrors": [{ "id", "name", "owner", "pairedAt", "lastSeenAt", "inConversation" }] }` |
| `DELETE /api/mirrors/{id}` | app, owner only | `204` |

The app saves a phone photo with `POST /api/scans` and the extra field `source=phone`; the answer is `{ "scanId" }` and no conversation follows. `DELETE /api/scans/{scanId}` removes a photo and its file. Photo addresses in the history carry a signature that works for one to two days, because an `<img>` cannot send a login.

`key` is 32 random bytes in lower-case hex, made by the mirror. Repeating a claim with the same code and key gives the same answer, in case the first one was lost. Otherwise it fails with `code_unknown` (404), `code_used` or `key_in_use` (409), or `code_expired` (410). A mirror that was paired before sends its old key as the bearer token while claiming; the old link then ends, so a former owner loses access.

## Audio format

- Audio sent by either side is raw PCM16, 24 kHz, mono.
- Audio chunks are base64 encoded in the JSON WebSocket messages.
- Each client audio chunk must decode to no more than 15 MiB.
- OpenAI Realtime image context is sent as one `conversation.item.create` user item containing a front-facing `input_text` label and one `input_image` data URL. The supported data URL formats are PNG and JPEG. The scan endpoint retains its 10 MiB upload limit. The image is stored in the private Neon Object Storage `uploads` bucket; Postgres stores its object key and MIME type.

## Client to backend

`POST /api/scans` takes exactly one front-facing file in multipart field `images` and a `userId` multipart field. Its returned `wsPath` includes that user ID. `GET /api/scans/{scanId}` requires the same `userId` as a query parameter.

Append audio:

```json
{"type":"audio.append","audio":"<base64 PCM16 bytes>"}
```

Commit an audio buffer when the client uses push-to-talk:

```json
{"type":"audio.commit"}
```

Optional text input for test clients:

```json
{"type":"text.input","text":"What can I improve?"}
```

When stopping playback after an interruption, the Pi tracks how much of each output item actually played and sends the truncation to the backend:

```json
{"type":"audio.playback_truncated","itemId":"item_123","contentIndex":0,"audioEndMs":1200}
```

`audioEndMs` is the played duration for that item content, not the time since the WebSocket connected. The backend maps this to OpenAI's `conversation.item.truncate` event. OpenAI's WebSocket protocol does not know how much audio the Pi played, so the Pi must measure playback and report the cutoff.

Interrupt the assistant when the Pi's local VAD hears the user. The backend sends `response.cancel` only if a response is in flight, drops its remaining audio deltas, and stops any queued reply:

```json
{"type":"audio.interrupt"}
```

When the Pi hears speech while the assistant is playing, it lowers the playback volume, sends the message below and then the audio. The backend answers with `audio.clear` if the words should stop her, or `{ "type": "audio.resume" }` if it was noise, a short "hmm" or "okay", a single stray word, or her own echo. After "Hey Noyela" or "wait" it answers nothing and she stays paused. If nobody speaks for 5 seconds, the Pi lets her go on from where she was and sends the same message with `"active": false`. If the words turn out to be for someone else, `{ "type": "audio.restore" }` brings back what `audio.clear` removed:

```json
{"type":"audio.overlap","active":true}
```

Report a failed capture after `scan.start` (reasons are free text up to 60 characters, e.g. `timeout`, `no_face`, `camera_error`). The same socket stays open and the model invites the user to retry:

```json
{"type":"scan.error","reason":"no_face"}
```

Wait for `{ "type": "status", "status": "talking" }` before sending audio or text.

## Backend to client

- `{ "type": "audio", "format": "pcm16-24000-mono", "itemId": "...", "contentIndex": 0, "responseId": "...", "audio": "<base64>" }` carries generated audio chunks. Keep these IDs with queued playback so truncation can name the exact item and content.
- `{ "type": "audio.clear" }` means discard queued assistant audio immediately. The scan conversation socket sends it when `input_audio_buffer.speech_started` arrives while a response is active; the normal conversation socket sends it when a non-empty user transcript arrives.
- `{ "type": "response_done", "responseId": "..." }` marks completion of an assistant response.
- `transcript_delta` carries incremental transcript text; `transcript` carries the completed item.
- `status` carries `talking` or `report_pending`. The client can poll `GET /api/scans/{scanId}` for final `ready` or `failed` status and the saved analyze response.
- `message` carries a brief service message, such as the OpenAI session-open fallback.
- `error` reports malformed or unsupported client protocol messages.

The client does not send OpenAI Realtime events directly. The backend validates and maps the messages above to Realtime events.

## Voice activity and interruptions

The backend configures OpenAI Server VAD with `interrupt_response: true` (`false` on the normal conversation socket), and these defaults: `REALTIME_NOISE_REDUCTION=far_field`, `VAD_THRESHOLD=0.5`, `VAD_SILENCE_DURATION_MS=700`, and `VAD_PREFIX_PADDING_MS=300`. The Pi cancels echo and gates its microphone before sending, so the threshold stays low enough for quiet speech from 1 m; the normal conversation socket sets `create_response: false` and creates each reply itself only after a non-empty user transcript, so noise never produces a reply. These are configurable in the backend environment for room and microphone tuning. A higher threshold requires louder speech; a shorter silence interval responds sooner but can cut in on pauses. OpenAI documents the VAD fields and defaults in its [Realtime client event reference](https://platform.openai.com/docs/api-reference/realtime-client-events).

The relevant OpenAI events are `response.output_audio.delta` (provides `item_id`, `content_index`, and `response_id`) and `input_audio_buffer.speech_started` (provides `item_id`). On the scan conversation socket, speech during a response clears the Pi playback queue and suppresses later audio deltas for the interrupted response. On the normal conversation socket, a reply that is already audible stops on `audio.interrupt` or when a non-empty user transcript arrives (the backend then sends `audio.clear` and answers the new words); noise with no words never stops it. Speech that starts before the first audio delta holds the reply back: if its transcript is empty the reply is created again, otherwise one reply answers everything the user said. See the [Realtime server event reference](https://platform.openai.com/docs/api-reference/realtime-server-events).

For playback truncation, the backend sends OpenAI `conversation.item.truncate` with `item_id`, `content_index`, and `audio_end_ms`; OpenAI returns `conversation.item.truncated` on success. See the [Realtime client event reference](https://platform.openai.com/docs/api-reference/realtime-client-events#realtime-client-events-conversation-item-truncate).

## Normal conversation

Connect one WebSocket to `/api/conversations/normal?userId={userId}` for ordinary warm conversation and the face scan. The unified `NormalConversationPrompt` handles both modes, and the backend greets first.

When the user shows intent to learn about their face or hair, the model calls `start_face_scan`. The backend sends `{ "type": "scan.start", "capture": "front", "mimeTypes": ["image/jpeg", "image/png"], "maxBytes": 10485760 }`. The Pi captures the front image and sends it on the same socket:

```json
{"type":"scan.image","mimeType":"image/jpeg","image":"<base64 image bytes>"}
```

The image must be JPEG or PNG and no larger than 10 MiB. The backend stores it through `/api/scans`, adds it as image context to the existing Realtime conversation, and sends `{ "type": "scan.ready", "scanId": "..." }`. The same WebSocket remains open; no second `wsPath` is returned. The assistant then conducts the face conversation with the criteria embedded in `NormalConversationPrompt`. The standalone scan WebSocket uses this same prompt and starts directly in face scan mode because its image is already present. For the one-socket normal flow, the maximum duration does not end the face conversation. When the user says they are done, Noyela asks whether they want to end the face conversation and prepare the report. The backend requires two clear affirmative answers to separate confirmation questions before honoring `end_conversation`. After confirmation, the backend closes the socket, calls `/api/analyze`, and the app can poll `GET /api/scans/{scanId}?userId={userId}` for the report. The Pi must treat that final socket close as expected; its reason includes the end trigger, such as `model_end`.

Between `scan.start` and `scan.image`/`scan.error` the idle timer is paused, and the backend does not reply to user speech. It does ask the model, outside the conversation, whether the words refuse the scan. If they do, it sends `{ "type": "scan.cancel" }`: the Pi stops capturing and sends neither `scan.image` nor `scan.error`. This works until `scan.ready`; a photo that was already being saved is deleted together with its scan record. If neither arrives within 90 seconds the backend treats it as a failed capture. Empty or wordless user transcripts are ignored: no reply, no `transcript` message, and they never advance or reset the end-confirmation gate. The model's request to end is rejected unless the latest real user utterance was a goodbye.

While the image is being stored, the backend asks the model whether the face is uncovered and turned to the camera. Glasses, light and blur are never a problem. If not, it sends `{ "type": "scan.retake", "reason": "covered" }` (or `"straight"`) instead of `scan.ready`, deletes that image, and waits for a new `scan.image`. After two retakes the next image is used as it is.

If storing the submitted image fails, the backend sends `{ "type": "scan.unavailable", "reason": "scan_start_failed" }`, leaves the same socket open, and asks the model to invite a retry.

## Local test client

Create a user with `POST /api/users`, then use its returned UUID for a one-image scan. This exercises a spoken-style text turn, collects the assistant's PCM reply as a WAV file, sends a goodbye turn, and polls for the saved report:

```sh
node scripts/testClient.js --user-id <userId> --front ./img/front.png
```

To simulate a dropped client socket immediately after the Realtime session becomes ready (which should still trigger report generation):

```sh
node scripts/testClient.js --user-id <userId> --front ./img/front.png --drop-after-ready
```

The backend must be running with `npm start`; `OPENAI_API_KEY` must be configured in `.env`. The script never prints the key.

## When a conversation ends

- A clear goodbye ("bye", "that would be it", "bas itna", "बाय") gets one short farewell and the backend closes with reason `user_done`, with or without a photo, 10 s later at the latest. A plain "thank you" counts too. She never asks for confirmation. After `IDLE_MS` without real words from the user, Noyela asks if they are still there and closes 25 seconds later.
- After a photo the report is prepared when the conversation closes. As a safety net the Pi closes the socket itself after `NOYELA_FACE_IDLE_S`.
- After `status: ending` or `status: report_pending` the socket closes. The client must hang up itself at that message: the network of a hosted backend may not pass on that the server closed the socket. The Pi first plays the audio it has already received.
