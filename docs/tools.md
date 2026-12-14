# Tools

Every tool the server offers, how changes are sent, and what the server never does. The change tools run only with `STRIPE_ENABLE_WRITES=true` (or `enableWrites` in a host's policy); see [configuration.md](configuration.md#access-control).

- Who gets the money is never chosen by a tool. A refund always goes back to the payment method of the original payment; nothing creates a payout or a transfer, touches a connected account, or changes bank details or payment methods (see [What the server never does](#what-the-server-never-does)).
- Every change is sent once, with an `Idempotency-Key`, and never repeated by the server.
- Deletion only of what has had no effect outside Stripe (a draft invoice, an invoice line not yet invoiced), with the status read right before.

## Tool list

All tools take Stripe ids as they appear in Stripe (`cus_…`, `pi_…`, `in_…`). Amounts are integers in minor units (125.50 DKK is `12550`) with a lower-case ISO 4217 currency code; dates in filters are `YYYY-MM-DD` (UTC, both days included). Lists return `{ data, hasMore, nextStartingAfter }`; give `nextStartingAfter` as `startingAfter` for the next page. Stripe's objects are returned as Stripe gives them. The two summing reads, `stripe_sales_by_day` and `stripe_overdue_by_customer`, are the exception: they answer in a fixed form (`outputSchema`) with amounts in the currency's main unit and an upper-case currency code, and dates in the account's time zone.

### Read

| Tool | Purpose |
|---|---|
| `stripe_check_connection` | Whether the key works, and whether it is live or a sandbox; on failure, why (key rejected, permission missing, Stripe unavailable). |
| `stripe_get_balance` | Available, pending and reserved balance per currency. |
| `stripe_list_balance_transactions`, `stripe_get_balance_transaction` | Movements of the balance (charges, refunds, fees, payouts), filterable by payout for reconciliation. |
| `stripe_list_payouts`, `stripe_get_payout` | Payouts to the company's own bank account. |
| `stripe_list_customers`, `stripe_search_customers`, `stripe_get_customer` | Customers by e-mail, by part of the name or phone, or by id (optionally with their open invoices). |
| `stripe_list_payment_intents`, `stripe_get_payment_intent` | Payments. |
| `stripe_list_charges`, `stripe_get_charge` | Charges: amounts captured and refunded, card brand and last four digits, receipt link. |
| `stripe_list_refunds`, `stripe_get_refund` | Refunds. |
| `stripe_list_disputes`, `stripe_get_dispute` | Disputes and their evidence deadlines. |
| `stripe_sales_by_day` | Sales per day (succeeded charges, gross) in the account's time zone, for up to 31 days, in a fixed answer form. |
| `stripe_overdue_by_customer` | Overdue open invoices summed per customer, with age brackets, in a fixed answer form. |
| `stripe_list_invoices`, `stripe_get_invoice`, `stripe_list_invoice_lines`, `stripe_list_invoice_items` | Invoices, their lines and pending invoice items. |
| `stripe_list_credit_notes`, `stripe_get_credit_note`, `stripe_preview_credit_note` | Credit notes, and what one would look like before it is made. |
| `stripe_list_subscriptions`, `stripe_get_subscription` | Subscriptions. |
| `stripe_list_products`, `stripe_get_product`, `stripe_list_prices`, `stripe_get_price` | Products and prices. |
| `stripe_list_payment_links`, `stripe_get_payment_link` | Payment links and what they sell. |

### Change *(writes enabled)*

Tools marked 💸 move money or release money held for the account; the gateway catalog marks them `movesMoney: true`.

| Tool | Purpose |
|---|---|
| `stripe_create_customer`, `stripe_update_customer` | Create a customer, or change name, e-mail, phone, description, address, languages, VAT treatment or metadata. Not payment methods, bank details or the credit balance. |
| `stripe_create_invoice` | Create a draft invoice (sent for payment by default, never finalized by itself). |
| `stripe_add_invoice_item` | Add a line from a price, or an amount with a description, to a draft invoice or the next invoice. |
| `stripe_update_invoice` | Change a draft's text, footer, due date or metadata. |
| `stripe_finalize_invoice`, `stripe_send_invoice` | Finalize an invoice, and e-mail it to the customer. |
| `stripe_void_invoice`, `stripe_mark_invoice_uncollectible` | Void an unpaid invoice, or mark it uncollectible. |
| `stripe_pay_invoice` 💸 | Collect an open invoice now from the customer's saved payment method, or mark it paid outside Stripe. The payment method cannot be chosen. |
| `stripe_delete_draft_invoice` | Delete a draft invoice; refused for anything but a draft. |
| `stripe_delete_invoice_item` | Delete an invoice line not yet invoiced or on a draft; refused otherwise. |
| `stripe_create_credit_note` 💸 | Credit all or part of an invoice and e-mail the credit note; on a paid invoice the credit can be refunded to the payer, put on the customer's balance or recorded as paid back outside Stripe. |
| `stripe_void_credit_note` | Void a credit note. |
| `stripe_create_refund` 💸 | Refund all or part of a payment to the payer. Refused unless the payment has succeeded, is not disputed and the amount is at most what is left. |
| `stripe_capture_payment_intent` 💸 | Capture an authorized payment, at most the amount authorized. |
| `stripe_cancel_payment_intent` 💸 | Cancel a payment that has not succeeded; a reservation is released to the payer. |
| `stripe_update_dispute` | Give written evidence for a dispute, and submit it. |
| `stripe_close_dispute` 💸 | Accept a dispute (the payer keeps the money). |
| `stripe_update_subscription` 💸 | Change items and quantities, end at the period end or take that back, pause or resume collection. Quantity changes are prorated onto the next invoice; switching to a price with another interval (or from free to paid) makes Stripe invoice and charge at once. |
| `stripe_cancel_subscription` | Cancel at the period end (default) or at once. |
| `stripe_create_product`, `stripe_update_product` | Create a product (optionally with a default price), change it, or archive it. |
| `stripe_create_price`, `stripe_update_price` | Create a price (one-time or recurring), or archive it. |
| `stripe_create_payment_link`, `stripe_update_payment_link` | Create a payment link for prices, or deactivate it. |

Every change accepts an optional `idempotencyKey` (8-100 letters, digits, underscores or dashes), sent as Stripe's `Idempotency-Key`. The server never repeats a change itself.

**Money twice.** For the tools that move money (`create_refund`, `capture_payment_intent`, `cancel_payment_intent`, `pay_invoice`, `close_dispute`, `create_credit_note`) a key is derived from the input when none is given: a SHA-256 over the tool, the payment or object, the amount (or "all") and an optional `reference` (for a credit note: the invoice, lines and amounts; never the memo, the e-mail choice or metadata). The same request sent again, after a timeout or by mistake, then carries the same key, and Stripe carries it out only once (Stripe keeps a key for 24 hours; after that the read before each change still refuses what no longer fits). A deliberately separate refund of the same amount on the same payment needs a different `reference` (or its own `idempotencyKey`). `update_subscription` keeps a new key per call: the same setting can rightly be sent again after it was turned back. Other changes keep a new key per call unless one is given.

**Outcome unknown.** When a change may have reached Stripe without a usable answer (a timeout, a dropped connection, a 5xx, or an answer that could not be read), the error text starts with the fixed `OUTCOME_UNKNOWN_TEXT` (exported from `./gateway`): the change may or may not have been carried out; look it up before doing anything else, and repeat it only with exactly the same input. A gateway result then also has `outcomeUnknown: true`, and so has the audit record of the error. On a 4xx Stripe has done nothing, and the error says that too.

## What the server never does

Whatever the configuration, no tool exists for these, and the client refuses such a request before anything is sent: only the changes in `ALLOWED_WRITES` are ever sent, never with a field in `FORBIDDEN_FIELDS` (both in `src/stripe/client.ts`, exported from `./gateway`, with the list `stripeNeverOffered`).

| Never | Why |
|---|---|
| Create, cancel or reverse a payout, or choose its destination | chooses who gets money |
| Transfers, and anything with connected accounts (Connect): `destination`, `transfer_data`, `on_behalf_of`, application fees | chooses who gets money |
| A refund to anyone but the payer: `instructions_email`, `origin`, a customer balance, reversed transfers | chooses who gets money |
| Change bank accounts, cards, payment methods or payment sources | bank details |
| Change a customer's credit or cash balance directly | moves money outside an invoice or a credit note |
| Change the account's settings, API keys, webhook endpoints, Treasury or Issuing | settings in the system |
| Delete a customer, a finalized invoice, or anything else with history | deletes something with history |
