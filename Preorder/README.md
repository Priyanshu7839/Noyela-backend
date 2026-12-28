# Pre-orders

Saves a customer's email and mirror choice in Neon, then emails a confirmation code through Hostinger.

| File | Purpose |
|---|---|
| `routes.js` | The `/api/preorders` endpoint, mounted in `index.js` |
| `service.js` | Validation, saving, cancelling and delivery |
| `mailer.js` | The Hostinger connection and the email itself |
| `schema.sql`, `migrate.js` | The `preorders` and `preorder_limits` tables |
| `preorder.test.js` | Tests, run in a temporary schema that is dropped afterwards |

## Turn on email

In `.env`, replace `HOSTINGER_EMAIL` and `HOSTINGER_EMAIL_PASSWORD` with a Hostinger mailbox and its password, then restart the server. Until then pre-orders are saved as `queued`. They are sent automatically after the restart.

## Endpoint

Every request carries `X-Preorder-Key`, a private 64-character key made by the browser. Only its hash is stored. Replies are `{ record, enabled }`, where `enabled` says whether email is set up.

- `GET /api/preorders` returns this browser's pre-order, or `null`.
- `POST /api/preorders` with `{ model, finish, email, consent: true }` saves one. `model` is `tabletop` or `wall`.
- `POST /api/preorders` with `{ retry: true, ref }` tries the email again, at most once a minute.
- `DELETE /api/preorders` with `{ ref }` cancels and removes it.

`mail` is `queued`, `sending`, `accepted` or `failed`. `accepted` means Hostinger took the message, not that it reached the inbox. Failed messages are retried every 15 minutes, up to six tries in total.

## Commands

```sh
npm run preorder:migrate   # creates the tables, safe to repeat
npm run preorder:test
```

See recent pre-orders:

```sql
SELECT created_at, email, model, ref, mail_status FROM preorders ORDER BY created_at DESC;
```
