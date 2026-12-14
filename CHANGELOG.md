# Changelog

## 0.2.1

- `stripe_sales_by_day` and `stripe_overdue_by_customer` give an error instead of a sum when Stripe's answer cannot
  be read: a sale whose captured amount is not a whole number (the charge's `amount` is used only when
  `amount_captured` is absent), an open invoice whose due date is missing or not a time (`null`, no due date, is still not overdue), or an answer from `GET /v1/account`
  that is not an account. Before, such a sale or invoice was left out of a `complete` answer, and such an account
  answer was taken as "no currency or time zone known".

## 0.2.0

- Two summing reads with a fixed answer form (`outputSchema`, and the answer as `structuredContent` and as JSON in
  the text), both read-only:
  - `stripe_sales_by_day`: what was sold per day, in the account's time zone (Europe/Copenhagen when the account does
    not give one), for `fromDate`-`toDate` (at most 31 days) or the last `days` (default 7). A sale is a succeeded,
    captured charge at the amount captured, refunds and fees not taken off. Sums in the currency most sales are in,
    in its main unit (zero- and three-decimal currencies converted), every day of the span included; sales in other
    currencies are counted in `notInCurrency`.
  - `stripe_overdue_by_customer`: who owes us money: open invoices with something left to pay and a due date before
    today, summed per customer (Stripe's customer id and `customer_name`), with totals, four age brackets and the
    oldest due date. Sums in the account's default currency; invoices in another currency are counted in
    `notInBaseCurrency`.
  - Both read at most 20 pages of 100 and say `complete: false` past that. Only sums, counts, dates, the customer id
    and name leave the server: no lines, e-mails, addresses or card details. They read `GET /v1/account` for the
    default currency and time zone; a key that may not read it gets Europe/Copenhagen (and, for overdue invoices, no
    currency: `currency` is null and every overdue invoice is counted in `notInBaseCurrency`).
- The MCP server now declares a tool's `outputSchema` when it has one. An answer that does not fit it is refused with a
  fixed error, without the data, on the MCP path and in the gateway (checked there after redaction).
- The package is not on npm: README and server.json no longer offer `npx`; install from the tarball on the GitHub
  release. `release.yml` attaches the tarball to a release for the tag and skips npm and the MCP Registry until the
  repository variable `NPM_PUBLISH` is `true`.
- Money twice: a change whose outcome is unknown (timeout, dropped connection, 5xx, unreadable answer) now gives a
  fixed answer that starts with `OUTCOME_UNKNOWN_TEXT`, with `outcomeUnknown: true` on the gateway result and in the
  audit record; it is never repeated. Tools that move money derive their `Idempotency-Key` from the input when none is
  given, so the same refund, capture, invoice payment, credit note or accepted dispute sent again is carried out once;
  a new `reference` input tells a deliberately separate one apart.

## 0.1.1

- Redaction keeps Stripe ids whole: for a key in the current format
  (`sk_`/`rk_`, mode, version digit, account id) the 6-character pieces are
  taken only from the secret part after the prefix and the account id, so ids
  of prices, payments, charges, refunds and invoices, which repeat the account
  id, are no longer cut to `‹redacted›`. The whole key is still redacted. (#11)

## 0.1.0

- First version, from the MCP server template (0.5.0). 59 tools for the
  everyday work in a Stripe account (API version pinned in
  `STRIPE_API_VERSION`):
  - Reads: the balance and balance transactions, payouts, customers (list,
    search, get with open invoices), payments, charges, refunds, disputes,
    invoices with lines and invoice items, credit notes (and a preview),
    subscriptions, products, prices and payment links.
  - Changes: create and update customers; create, fill, update, finalize,
    send, void, mark uncollectible and pay invoices; delete a draft invoice or
    an invoice line not yet invoiced (status read right before); create and
    void credit notes; refund a payment to the payer; capture and cancel
    payments; answer and accept disputes; update and cancel subscriptions;
    create and update products, prices and payment links.
- Money: the tools that move money (refund, capture, cancel a payment, pay an
  invoice, credit note, accept a dispute, and update a subscription, which can
  make Stripe charge at once) are marked `movesMoney` in the gateway
  catalog and in `resolveStripeChange`. No tool can choose or change who gets
  the money: a refund goes back to the original payment method; nothing
  creates payouts or transfers or touches connected accounts, bank details,
  payment methods or account settings. The client sends only the changes on
  its fixed list (`ALLOWED_WRITES`) and refuses a body with a field that
  chooses a receiver (`FORBIDDEN_FIELDS`).
- Every POST carries an `Idempotency-Key` (the caller's `idempotencyKey`, or
  a new one); a change is never repeated by the server, and an error after
  which a change may have happened says so.
- Errors: the HTTP status, Stripe's error type and code from a fixed list,
  our own hint, and Stripe's `Request-Id` as failure metadata; never Stripe's
  message.
- Gateway (`./gateway`): `apiKey` is required (a restricted key, a secret key
  or a Stripe App's OAuth access token), sent only to `api.stripe.com` as
  `Authorization: Bearer`.
