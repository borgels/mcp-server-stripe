# Embedding (`./gateway`)

A host application can run the tools in-process instead of over MCP:

```ts
import { createStripeGateway, stripeToolCatalog } from 'mcp-server-stripe/gateway';

const gateway = createStripeGateway({ apiKey: account.accessToken, policy: { enableWrites: true } });
const change = gateway.resolveChange('create_refund', { paymentIntentId: 'pi_123', amount: 2500 });
// change.change.movesMoney === true; log it, then:
const result = await gateway.callTool('create_refund', { paymentIntentId: 'pi_123', amount: 2500 }, { caller: 'person-42', requestId: 'call-1' });
```

- **Explicit credentials.** `apiKey` is required; a missing or unusable key throws when the gateway is created. The address is `https://api.stripe.com`; under a host's policy only that host (or a loopback mock) is accepted. A gateway never reads `STRIPE_API_KEY` or `STRIPE_BASE_URL` from the environment. Refreshing a Stripe App's access token is the host's job: create a gateway with the current token.
- **Several tenants in one process.** Create one gateway per Stripe account. Each instance redacts error text, tool results and audit records with its own key only; no secret is kept in a process-wide registry, and a dropped instance releases its key.
- **Instance policy from the host.** Pass `policy`: `enableWrites` (default false), `disabledTools` (must name known tools) and `audit`, a function that receives each audit record instead of `STRIPE_AUDIT_LOG` (without it the instance writes no audit; a change does not run if the sink throws on its start record). An instance with `policy` reads none of `STRIPE_ENABLE_WRITES`, `STRIPE_DISABLED_TOOLS`, `STRIPE_AUDIT_LOG` or `STRIPE_ALLOW_CUSTOM_BASE_URL`. Per-user and per-tenant authorization is the host's job.
- **Tool catalog.** `stripeToolCatalog` is a frozen list of every tool: `name` (without the `stripe_` prefix), `title`, `description`, `riskLevel` (`read`, `write` or `destructive`), `enabledByDefault`, `inputSchema` (JSON Schema), `upstream` (the requests the tool may make: `access`, `method`, path template), `broad` (false for every tool), `movesMoney` (true for the 💸 tools in [tools.md](tools.md)), `requiresConfirmation` (the same value, under the name hosts built from the server template read; this server asks for no confirmation itself) and, for a change, `change`: its `action`, `record`, `movesMoney` and `logFields`.
- **What a change does, before it is sent.** `resolveStripeChange(tool, input)` (or `gateway.resolveChange`, which also leaves out a value that holds a piece of the instance's key) validates the input as `callTool` does and returns `{ tool, action, record, movesMoney, values }`. `values` holds only the `logFields` that have their type: Stripe ids, amounts in minor units, currencies, flags, words from fixed lists (a reason, a feedback), and for an update the names of the fields given (`fields: "email,name"`); never a name, an e-mail address, a description or metadata.
- **Result format.** A successful `callTool` result has `structuredContent` (Stripe's data, as it came) and one text block: a short summary, a blank line, and the same data as compact JSON. An error result has only its text and, when Stripe answered with an HTTP error, `failure: { httpStatus, requestId? }` (Stripe's `Request-Id`), and `outcomeUnknown: true` when a change may or may not have been carried out (see Outcome unknown in [tools.md](tools.md)). The text holds the status, Stripe's error type and code only when they are on a fixed list we wrote down (`resource_missing`, `charge_already_refunded`, `card_declined`, ...), our own hint, and for a change whether it can have been carried out; never Stripe's message.
- **Act as a person.** Stripe's API has no users of its own: every call is made as the account the key belongs to. A valid `actAs` in the call context is accepted and sent nowhere; a malformed one refuses the call before anything is sent. The host's own log is where the person is recorded.
