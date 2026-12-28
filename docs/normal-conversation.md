# Normal conversation

## User identity

Create an app-local user with `POST /api/users`; the server returns `{ "userId": "<uuid>" }`. Keep that ID in the client and send it with each `POST /api/scans` upload. This ID links scan images to the user; it is not an authentication credential.

## WebSocket

Connect to `/api/conversations/normal?userId=<uuid>`. The backend opens an OpenAI Realtime session using `NormalConversationPrompt`, sends an audio greeting, and accepts the same PCM16 24 kHz mono and text messages as the scan conversation.

After `IDLE_MS` (2 minutes) without real words from the user, Noyela asks once whether they are still there. If nobody answers within 25 seconds, the conversation closes with reason `user_silent`, with or without a face scan. Noise and talk between other people do not count as an answer.

Normal conversation and face scan use one WebSocket and one `NormalConversationPrompt`. The existing scan socket also uses this prompt and starts directly in face scan mode when an image is present. Normal chat is warm and general and does not comment on the user's face, skin, or hair unless asked. When the user shows intent to learn about their face or hair, the model calls `start_face_scan`.

The backend sends `scan.start` on the same socket, asking the Pi to capture a front image. The Pi sends a `scan.image` message with base64 JPEG or PNG data (up to 10 MiB). The backend stores the image through `/api/scans`, adds it to the existing Realtime session, then sends `scan.ready` with the new `scanId`. The same socket continues in face scan mode. The maximum duration does not end this face conversation; it waits for the user's explicit confirmation or the silence check above. When the user says they are done, Noyela asks for confirmation twice. The backend honors `end_conversation` only after two clear yes answers; otherwise the conversation stays open. A client disconnect or Realtime failure still ends the session and triggers report generation. After explicit confirmation, `/api/analyze` is called and the report is saved as usual.

No pre-saved image is needed for this flow; the Pi captures and uploads the image after `scan.start`.

## Noise handling and failed captures

Replies are created by the backend only after a non-empty user transcript (`create_response: false` on this socket). The Pi may send `audio.interrupt` (cancels the active response) and `scan.error {reason}` (capture failed; the model invites a retry on the same socket). See `docs/protocol.md`.

## Products and recommendations

The prompt in `src/prompts/normalConversationPrompt.js` assumes a user in India and switches to the US library only when the user asks or lives there. Noyela never comments on photo quality, answers questions about looks directly, and names only products returned by the `recommend_products` tool. `src/services/productRecommender.js` picks them from an in-memory copy of the `products` table (refreshed hourly), preferring products the library links to the concern, then name matches at a typical price. Medicines, equipment, samples and multipacks are stored with `recommendable = false` and never suggested.

Load or refresh the library with `node scripts/migrate.js` and then `node scripts/importProducts.js <products.csv> <library.sqlite>`. The backend picks up changes within an hour, or at once after a restart.

## What is stored

Each conversation is one row in `conversations`: `day` (calendar day in India), `messages`, `current_products` (what the user already uses, with the library `sku` when it clearly matches), `recommended_products` (each with `mentioned`, true when Noyela actually named it) and `scan_id`, its first photo. `conversation_images` lists every photo of the conversation in order. The `conversation_days` view groups them per user and day and includes the photo's object storage key:

```sql
SELECT day, conversations FROM conversation_days WHERE user_id = '<userId>' ORDER BY day DESC;
```

## History for the app

`GET /api/users/{userId}/history` returns up to 200 conversations, newest first, with messages, products and `photos`. One entry is one conversation, from "Hey Noyela" until it closes. Each photo has its own report results and a `url` (`GET /api/scans/{scanId}/photo?userId={userId}`). Conversations from before the `conversations` table are rebuilt from their scan transcripts. The user ID is the only protection, so these routes must not be public until accounts exist.

## Products in use, suggestions and approval

For each suggestion, `conversations.recommended_products` keeps an `id`, the `concern` (such as "Midday shine"), the user's own words in `reason`, the suggested product, and in `replaces` the product of the same type the user uses now. `user_products` holds what each user uses, with their feedback, and is updated from the `recommend_products` and `note_product` tools. The app answers with `POST /api/users/{userId}/suggestions/{id}` and `{"decision":"swap"}` or `{"decision":"keep"}`. The first answer is final. A swap marks the suggested product as `planned`. It becomes `in_use`, and the one it replaces `stopped`, when the user says they started it or the app calls `POST /api/users/{userId}/products/started` with `{"key":"..."}`.

At the start of each conversation, `src/services/userProducts.js` adds the products in use and the latest suggestions with their answers to the prompt. If that takes longer than 1.5 seconds, the conversation starts without them.

## Several photos in one conversation

The model may call `start_face_scan` again whenever it needs a new look, up to 8 photos per conversation. Each photo is its own `scans` row with its own image and report; all of them belong to the same `conversations` row. Transcripts stay with the first scan. Reports are made one after another when the conversation closes.

## Looking up the user's own products

When a user names a product that is not in the library, `src/services/productLookup.js` finds out on the web what it is (type, main ingredients, purpose, whether it is a medicine). Only the product name is sent. Results are kept in `product_lookups`, so each product is looked up once. A reply waits at most 4.5 seconds for it. Noyela uses this to pick something similar and to answer questions about the user's own product, but recommends only from the `products` table. Medicines are never paired with a suggestion.

## Routines and price levels

`recommend_products` and `create_routine` take a `price_level` of `budget`, `mid` or `luxury`. In India, premium starts at ₹1,000 and luxury at ₹2,000. `src/services/routineBuilder.js` makes a skin routine (morning and night, always with sunscreen, without retinol or strong acids) or a hair routine, keeps what the user already owns, and adds up what is left to buy. Routines are saved in `user_routines`; the history response returns the newest one for skin and for hair in `routines`, which the app shows in My Plan.

Noyela opens with a question about one product at most once every three days per product (`user_products.asked_at`).
