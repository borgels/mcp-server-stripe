# Configuration

How the server gets access to Stripe, every setting it reads, and the Docker image.

## Access

The server authenticates with one secret, sent as `Authorization: Bearer` to `api.stripe.com` only:

- **A Stripe App with OAuth** (for a host serving many accounts): the account owner installs the app and accepts its permissions; the host keeps the access token (valid for one hour) and refreshes it with the refresh token, and gives the current access token to the gateway. The permissions the tools need are listed below.
- **A restricted key** (recommended for one account): in the Stripe Dashboard, *Developers → API keys → Create restricted key*. Give it only what you will use:

| Permission | Level | Used by |
|---|---|---|
| Balance, Balance transaction sources, Payouts | Read | balance, balance transactions, payouts, the connection check |
| Customers | Write (Read for reads only) | customers |
| Charges and Refunds, PaymentIntents | Write | payments, charges, refunds, capture and cancel |
| Invoices, Credit notes | Write | invoices, invoice items, credit notes |
| Subscriptions | Write | subscriptions |
| Products, Prices | Write | products, prices |
| Payment Links | Write | payment links |
| Disputes | Write | disputes |
| The account's own details (`GET /v1/account`) | Read, optional | the default currency and time zone of `sales_by_day` and `overdue_by_customer`; without it Europe/Copenhagen is used |
| Transfers, Connect, Payouts write, Treasury, Issuing, Webhook endpoints, everything else | None | not used |

A secret key also works but gives the key far more than the tools use. A sandbox key works the same way and is what to try the server with: `check_connection` says whether the key is live or a sandbox key.

Every request asks for one API version (`STRIPE_API_VERSION` in `src/stripe/client.ts`), so answers have the same shape whatever the account's default version is.

## Environment variables

Configuration is read from the environment (see `.env.example`). Invalid numbers, booleans, URLs and unknown tool names stop the server at startup. Booleans accept `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off`.

### Stripe

| Variable | Default | Description |
|---|---|---|
| `STRIPE_API_KEY` | – | **Required.** A restricted key (recommended), a secret key, or an OAuth access token of a Stripe App. |
| `STRIPE_BASE_URL` | `https://api.stripe.com` | Only for a local mock (loopback `http` is allowed); any other host needs `STRIPE_ALLOW_CUSTOM_BASE_URL`. |
| `STRIPE_ALLOW_CUSTOM_BASE_URL` | `false` | Allow a base URL outside `api.stripe.com`. |
| `STRIPE_TIMEOUT_MS` | `30000` | Timeout per request attempt. |
| `STRIPE_MAX_CONCURRENCY` | `4` | Maximum concurrent requests to Stripe (Stripe allows 25 per second in a sandbox, 100 live). |
| `STRIPE_MAX_RESPONSE_BYTES` | `10485760` | Largest response body read (at most 100 MB). |

### Access control

| Variable | Default | Description |
|---|---|---|
| `STRIPE_ENABLE_WRITES` | `false` | Enable the change tools. |
| `STRIPE_DISABLED_TOOLS` | – | Comma-separated tool names to disable, with or without the `stripe_` prefix. |
| `STRIPE_AUDIT_LOG` | – | Path of a JSONL audit log: one record per tool call start, finish and error, with Stripe ids, amounts and words from fixed lists in clear, other text hashed, metadata by its number of keys, duration, status and the caller passed by an embedding host. Change tools refuse to run if the log cannot be written. |

### HTTP transport

| Variable | Default | Description |
|---|---|---|
| `MCP_HTTP_TOKEN` | – | Bearer token, at least 32 printable ASCII characters (also on loopback). Required unless bound to loopback. |
| `MCP_HTTP_HOST` or `HOST` | `127.0.0.1` (`0.0.0.0` in the image) | Bind address; `MCP_HTTP_HOST` takes precedence. |
| `PORT` | `3000` | Listen port. |
| `MCP_ALLOWED_ORIGINS` | localhost origins | Comma-separated browser origins allowed to call the server. |
| `MCP_ALLOW_ANY_ORIGIN` | `false` | Allow any origin; requires a token. |
| `MCP_ALLOWED_HOSTS` | loopback names on a loopback bind | Comma-separated accepted `Host` header names. |
| `MCP_MAX_BODY_BYTES` | `10485760` | Maximum request body. |
| `MCP_AUTH_FAILURE_LIMIT`, `MCP_AUTH_FAILURE_WINDOW_MS` | `20`, `60000` | Failed-authentication limit per client address; `0` disables it. |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | `false` | Permit a non-loopback bind without a token. Only for isolated networks. |

## Docker and HTTP

Images are published to `ghcr.io/borgels/mcp-server-stripe`: `latest` and the commit SHA from `main`, and `vX.Y.Z` for release tags. The container serves streamable HTTP at `/mcp` on port 3000, plus an unauthenticated `GET /healthz`.

```bash
TOKEN=$(openssl rand -hex 32); echo "$TOKEN"
docker run -d --name stripe-mcp -p 127.0.0.1:3000:3000 \
  -e STRIPE_API_KEY=<restricted key> \
  -e MCP_HTTP_TOKEN="$TOKEN" \
  ghcr.io/borgels/mcp-server-stripe:latest

claude mcp add --transport http stripe http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer $TOKEN"
```

To keep an audit log in the container, mount a writable directory and point `STRIPE_AUDIT_LOG` into it (e.g. `-v stripe-audit:/audit -e STRIPE_AUDIT_LOG=/audit/audit.jsonl`); the image runs as the `node` user and `/app` is not writable.

Clients send `Authorization: Bearer <MCP_HTTP_TOKEN>`. The server will not start on a non-loopback address without a token of at least 32 characters. It does not terminate TLS; run it behind a reverse proxy or gateway that does.
