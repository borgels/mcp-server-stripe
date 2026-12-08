# Security

How the server protects the key and the account, and where the responsibility of the client or host begins. The server does no per-user authorization itself. Report vulnerabilities as described in [SECURITY.md](../SECURITY.md).

## Security model

- **One shared identity.** Every caller acts with the rights of the configured key. Use a restricted key or a Stripe App with the permissions in [configuration.md](configuration.md#access), and rotate keys regularly.
- **Per-user authorization belongs in front of the server.** The server checks a single bearer token and does not know the end user. For multi-user use, run it behind an identity-aware gateway that decides which users may call which tools, or embed it through `./gateway` and pass the caller into the audit log.
- **Writes are off by default.** Read-only tools get a client that refuses anything but GET. When `STRIPE_AUDIT_LOG` (or a host's audit sink) is set, a change does not run unless its start record is written.
- **Money moves only where Stripe sends it.** No tool takes a field that chooses who gets money, and the client refuses such a field anyway. Refunds, captures and invoice payments are checked against Stripe's current state right before, and sent once.
- **Upstream content is untrusted input.** Customer names, descriptions and metadata are written by people; tool results label them as data.
- **The key stays on Stripe's origin.** Redirects are never followed, the base URL must be `https://api.stripe.com` (or a loopback mock), and errors and audit records are redacted and size-capped.
- **The HTTP transport fails closed.** It refuses to start on a non-loopback address or with any origin allowed unless a token is set, compares tokens in constant time, throttles failed authentication per client address, checks `Origin` and `Host`, and caps request bodies.

## Threat model

What this server guarantees about the key, and what it does not. It is the yardstick for every change that touches errors, results or audit.

**Scope.** Guarantees (a), (b) and (c) apply to the embeddable gateway (`./gateway`), the surface a multi-tenant host uses. The standalone MCP server, configured from the environment for one key, keeps best-effort redaction.

**Guaranteed:**

- **(a) The key never reaches anything persisted or shared:** audit sinks and the audit log file, logs, error texts. Errors are our own texts; audit records and everything a gateway instance returns are redacted with the instance's own key before they leave it.
- **(b) No vendor-controlled free text in errors.** An error carries our own fixed text, the HTTP status, numbers we parse (Retry-After), and Stripe's error type and code only from a fixed list we wrote down; never a response body, Stripe's message or parameter name, a redirect's `Location`, or the message of an error thrown while reading a response. A failure kept inside an otherwise returned result (the open invoices of `get_customer`, the line items of `get_payment_link`) is the status or a fixed text as well. Stripe reports no failures inside a successful body; the failure fields of a payment (`failure_message`, `last_payment_error`) are data about that payment and are passed on as data.
- **(c) Results go only to the tenant whose key it is.** One gateway instance per tenant; every call runs in a scope of its own; nothing about a tenant is kept in process-wide state.

**Not guaranteed (residual risk):** data that echoes the key back. Results are redacted on a best-effort basis: the exact key, its URL- and JSON-encoded forms and any piece of 6 characters or more of its secret part are replaced by `"‹redacted›"` before anything is serialised, and a result that still holds such a piece is withheld whole. A Stripe key in the current format (`sk_` or `rk_`, the mode, then a version digit and the account id) begins with the account id, which Stripe also puts in the ids of prices, payments, charges, refunds and invoices; so for such a key the pieces are taken only from the part after the prefix and the next 17 characters (the version digit and the account id), and those ids come back whole. Any other key gives pieces from its whole length.

**Key admission.** A gateway accepts only printable ASCII of at least 16 characters, and, as a cheap first filter, refuses a key that shares a piece of 6 characters with a string literal in `src/` (`src/fixed-corpus.generated.ts`, kept up to date by a test). The refusal never repeats the key.
