# linq-grokbot-text-channel

**⚠️ Experimental**: Linq → Cursor Grok Bot webhook forwarder with signature verification and rate limiting (not a production SMS gateway product).

Wire a **Linq Shared / Free** number to a **Grok Bot** (Cursor agent) over a durable webhook path with cryptographic signature verification and rate limiting.

Linq Free/Shared is **inbound-first**: Linq can POST `message.received` to a public HTTPS URL, but it will **not** attach a custom `Authorization: Bearer` header. Cursor agent webhooks **require** Bearer auth. This repo's tiny Vercel forwarder is the hop that adds the header.

```
Linq (message.received)
  → public HTTPS forwarder (this repo / Vercel)
    → Cursor agent webhook (Bearer)
```

A **5-minute poll backup** (agent routine) covers missed webhooks. **Never advance `last-seen` until after a successful outbound send.**

The forwarder **ACKs Linq immediately** with `{ ok: true, accepted: true, queued: true }` and forwards to Cursor via Vercel `waitUntil`. The response indicates the request has been **accepted/queued**, not that it has been successfully forwarded (async pattern). If it awaited Cursor before responding, Linq would redeliver the same `event_id` during long agent wakes and the desk would answer repeatedly.

## Security Features

This forwarder implements common protections for public webhook endpoints:

### 1. Webhook Signature Verification (Required unless bypassed)
- Supports [Standard Webhooks](https://docs.linqapp.com/guides/webhooks/) format (`webhook-id`, `webhook-timestamp`, `webhook-signature`)
- Accepts space-separated multiple `v1,{base64}` signatures (any match succeeds)
- Scheme is pinned by config (`LINQ_SIGNATURE_SCHEME`, default `standard`); the untimestamped legacy `X-Webhook-Signature` is accepted only with `LINQ_SIGNATURE_SCHEME=legacy`
- Standard secrets must be `whsec_` + canonical base64 of at least 24 bytes; malformed secrets reject every request
- Uses constant-time comparison to prevent timing attacks
- Rejects webhooks older than 5 minutes (replay protection)
- **Verifies against raw body bytes** (never re-serializes JSON)
- **Fails closed**: When `LINQ_WEBHOOK_SECRET` is not set, unsigned webhooks are rejected with 401 unless `ALLOW_UNSIGNED_WEBHOOKS=1` is explicitly set. That flag is ignored in production (`VERCEL_ENV` or `NODE_ENV` = `production`).
- **Security**: When a secret IS configured, invalid or missing signatures always fail with 401, regardless of `ALLOW_UNSIGNED_WEBHOOKS` setting.

### 2. Sender Validation
- Returns **200 with `{ ok: true, skipped: true, reason: "missing_sender" }`** on `message.received` events with no identifiable sender (consistent with Linq retry semantics — it retries 429/5xx, not ordinary 4xx)
- Prevents forwarding of unidentifiable messages

### 3. Event Type Validation
- Only accepts known Linq event types (`message.received`, `message.sent`, etc.)
- Rejects unknown event shapes with 400 error

### 4. Request Body Size Limits
- Maximum body size: 256KB (hardcoded constant)
- Early `Content-Length` validation before reading body
- Stream termination if size exceeded during reading
- Returns **413 Payload Too Large** for oversized requests
- Prevents memory exhaustion from unbounded request bodies

### 5. Event Deduplication
- Uses `webhook-id` (Standard Webhooks) or `event_id` as idempotency key
- Returns **200 with `{ ok: true, skipped: true, reason: "duplicate" }`** for duplicates
- In-memory dedupe store (10-minute retention)
- **Note**: In-memory stores are **per-isolate** (each serverless instance has its own copy). For multi-instance deployments, consider Vercel KV or Upstash Redis for shared state

### 6. Rate Limiting
- 100 requests per 5 minutes per IP address (extracted from `x-forwarded-for` first hop only for accurate client identification)
- Applied **after** signature verification; failed verifications use a separate bucket so they cannot throttle real deliveries
- Over-limit requests get **429 with `Retry-After`** so Linq retries instead of dropping the event
- `X-RateLimit-Limit` and `X-RateLimit-Remaining` headers on verified (accepted) deliveries
- In-memory store (per-isolate; consider shared store for production scale)

### 7. Security Headers
- `X-RateLimit-Limit` and `X-RateLimit-Remaining` on verified (accepted) deliveries

## Quickstart

### 1. Deploy the forwarder

```bash
cd forwarder
npx vercel          # first time: link / create project
npx vercel --prod
```

Copy `forwarder/.env.example` → set in Vercel → Project → Settings → Environment Variables:

| Variable | Purpose |
|----------|---------|
| `CURSOR_WEBHOOK_URL` | Cursor agent webhook URL |
| `CURSOR_WEBHOOK_KEY` | Bearer token for that webhook |
| `ALLOWLIST` | Comma-separated E.164 phones (e.g. `+15551234567`) |
| `LINQ_WEBHOOK_SECRET` | **Required** unless `ALLOW_UNSIGNED_WEBHOOKS=1` is set: Linq webhook signing secret (format: `whsec_...`). When set, invalid signatures always fail regardless of bypass flag |
| `LINQ_SIGNATURE_SCHEME` | `standard` (default, timestamped Standard Webhooks) or `legacy` (`X-Webhook-Signature`, no timestamp). Only the configured scheme is accepted |
| `REQUIRE_LINQ_SIGNATURE` | Set to `1` to enforce signature verification (recommended when secret is set) |
| `ALLOW_UNSIGNED_WEBHOOKS` | Set to `1` to allow unsigned webhooks when NO secret is configured, outside production only (ignored when `VERCEL_ENV`/`NODE_ENV` is `production`). Does not override signature failures when a secret IS set |

Redeploy after setting env. Health check: `GET https://YOUR_DEPLOYMENT/` → `{ "ok": true, ... }`.

### 2. Point Linq at the forwarder

Create a Linq webhook for inbound messages only:

```bash
linq webhooks create \
  --url "https://YOUR_DEPLOYMENT/" \
  --events message.received
```

(Exact CLI flags may vary by Linq CLI version; equivalent: Dashboard → Webhooks → `message.received` → your Vercel URL.)

**Important**: Save the webhook signing secret (`whsec_...`) and set it as `LINQ_WEBHOOK_SECRET` in Vercel environment variables, then redeploy.

### 3. Desk persona + webhook routine

- Copy [`templates/linq-desk-persona.md`](templates/linq-desk-persona.md) into your Grok Bot / desk agent instructions. Fill placeholders (`YOUR_BOT_PHONE`, chat ids, escalate agent).
- Create a **Grok Bot webhook routine** using snippets from [`templates/webhook-routine.md`](templates/webhook-routine.md) (wake on forwarded payload + 5‑min poll backup; last-seen only after send).

### 4. Smoke test

Text the Linq number from an allowlisted phone. Confirm:

1. Forwarder returns fast `200` with `{ ok: true, accepted: true, queued: true }` (check Vercel logs for the upstream hop).
2. Cursor agent wakes and replies via Linq.
3. Poll path still works if you temporarily disable the Linq webhook.

## Docs

- [Architecture](docs/architecture.md) — why the Vercel hop, Free/Shared constraints, last-seen rule
- [Desk persona template](templates/linq-desk-persona.md)
- [Webhook + poll routine snippets](templates/webhook-routine.md)

## Webhook version compatibility

The forwarder supports both Linq webhook formats:

- **V2** (`webhook_version: 2026-02-03`): Sender at `data.sender_handle.handle`, direction at `data.direction` (`inbound`|`outbound`)
- **V1** (legacy): Sender at `data.from_handle.handle` or nested `message.from` fields, from-me via `is_from_me` flags

The parser resolves sender and from-me status across both versions automatically.

## Security Configuration

### Recommended for Production

1. **Set `LINQ_WEBHOOK_SECRET`**: Get your signing secret from Linq when creating the webhook (step 2 above). The secret will be in the format `whsec_...` (Standard Webhooks). A raw legacy secret also requires `LINQ_SIGNATURE_SCHEME=legacy`.

2. **Set `REQUIRE_LINQ_SIGNATURE=1`**: Enforce signature verification (fail closed).

3. **Use a tight `ALLOWLIST`**: Restrict which phone numbers can trigger the bot.

4. **Keep secrets out of git**: Use Vercel environment variables or a secrets manager.

### Development Mode

For local testing without a signing secret:
- Set `ALLOW_UNSIGNED_WEBHOOKS=1` to bypass signature verification when no secret is configured
- The forwarder will log clear warnings when accepting unsigned webhooks
- Ignored in production deployments
- **Important**: This flag does NOT bypass signature failures when `LINQ_WEBHOOK_SECRET` is configured

### Multi-Instance Deployments

The in-memory dedupe and rate limit stores work for single-instance deployments. For production scale with multiple instances:
- Consider [Vercel KV](https://vercel.com/docs/storage/vercel-kv) or [Upstash Redis](https://upstash.com/) for shared state
- Update the dedupe and rate limit logic to use the shared store

## Technical Notes

### Raw Body Parsing on Vercel

**Critical**: On plain Vercel `/api` routes (not Next.js), `module.exports.config.api.bodyParser = false` is ignored by Vercel's runtime. The forwarder uses `req.on('data')` / `req.on('end')` to buffer raw bytes for HMAC verification.

**Do NOT use** `for await (const chunk of req)` — it hangs/yields empty on Vercel's patched stream and breaks signature verification → 401 failures.

### Rate Limit Key Normalization

Client IP is extracted from `x-forwarded-for` (first hop only). Vercel's `x-forwarded-for` format is `"client-ip, proxy1, proxy2, ..."` — we only want the actual client IP, not the proxy chain.

## Security Summary

- **Webhook signatures**: Configure `LINQ_WEBHOOK_SECRET` for production. The forwarder fails closed: unsigned webhooks are rejected with 401 unless `ALLOW_UNSIGNED_WEBHOOKS=1` is explicitly set (not recommended for production). When a secret IS configured, invalid signatures always fail regardless of bypass flag.
- **Raw body verification**: Signature verification uses raw body bytes (never re-serializes JSON).
- **Sender validation**: Returns **200 with `{ ok: true, skipped: true, reason: "missing_sender" }`** for `message.received` events with no identifiable sender (consistent with Linq retry semantics).
- **Event type validation**: Only known Linq event types are accepted.
- **Rate limiting**: 100 requests per 5 minutes per IP address (first hop from `x-forwarded-for`). Applied after signature verification; over-limit deliveries get 429 so Linq retries.
- **Deduplication**: Events are deduplicated by `webhook-id` or `event_id` (10-minute window). Returns 200 skipped for duplicates.
- **Secrets management**: Keep `CURSOR_WEBHOOK_KEY`, `LINQ_WEBHOOK_SECRET`, and phone numbers out of git.
- Do **not** run long-lived "webhooks listen" tunnels for production; use this public HTTPS path.

## License

MIT — see [LICENSE](LICENSE).
