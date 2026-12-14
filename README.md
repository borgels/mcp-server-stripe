# mcp-server-stripe

A [Model Context Protocol](https://modelcontextprotocol.io) server for the [Stripe API](https://docs.stripe.com/api). It lets Claude, or any other MCP-capable assistant, do the everyday work in a Stripe account: look up customers, payments, invoices, subscriptions, payouts and the balance, and, when changes are turned on, create and send invoices and credit notes, refund a payment to the payer, change or cancel subscriptions, and keep products, prices and payment links up to date.

> This is an independent, unofficial project. It is not developed, endorsed or supported by Stripe.

- **Read-only by default.** Changes run only when you turn them on, one Stripe account per server.
- **Who gets the money is never chosen by a tool.** A refund always goes back to the payer; nothing creates a payout or a transfer, touches a connected account, or changes bank details or payment methods.
- **Sent once.** Every change carries an idempotency key, so the same payment or refund sent twice by mistake is carried out only once.

## What you can ask

The answers below are shortened. The account, customers and numbers are made up.

**"How much is in our Stripe balance, and when is the next payout?"**
> Available: 48,210.00 DKK; pending: 12,940.00 DKK. The next payout of 31,500.00 DKK is expected on Thursday.

Uses `stripe_get_balance` and `stripe_list_payouts`.

**"Which invoices are overdue?"**
> 6 open invoices are past their due date, for 23,870.00 DKK in total. The largest is 8,400.00 from Harbour Foods, due 12 days ago.

Uses `stripe_list_invoices`.

**"What have we sold this week?"**
> 142 payments for 61,870.00 DKK in the last 7 days; Friday was the best day with 14,200.00. 3 payments in EUR are not included.

Uses `stripe_sales_by_day`.

**"Who owes us money?"**
> 9 customers owe 41,350.00 DKK on overdue invoices. Harbour Foods owes the most, 12,400.00, the oldest due 47 days ago.

Uses `stripe_overdue_by_customer`.

**"Invoice Bluebell Cafés for 3 workshops at 4,500 kr. each and e-mail it."**
> Invoice for Bluebell Cafés: 3 × workshop at 4,500.00, 13,500.00 DKK, finalized and e-mailed. Due in 30 days.

Uses `stripe_search_customers`, `stripe_create_invoice`, `stripe_add_invoice_item`, `stripe_finalize_invoice` and `stripe_send_invoice`.

**"Refund 250 kr. of Maria Holm's last payment; one item was damaged."**
> 250.00 DKK is refunded to the card Maria Holm paid with. The rest of the payment (1,140.00) stands.

Uses `stripe_list_payment_intents` and `stripe_create_refund`.

**"Which payout on 2 December covers which payments?"**
> The payout of 31,500.00 DKK covers 42 charges (33,180.00), 2 refunds (−940.00) and Stripe fees (−740.00).

Uses `stripe_list_balance_transactions`.

## What it covers

| Area | What the assistant can do |
|---|---|
| Balance and payouts | Balance, balance transactions and payouts (read) |
| Customers | Read, search, create and update (no payment methods or bank details) |
| Payments | Read payments, charges, refunds and disputes; refund to the payer, capture or cancel a payment, answer or accept a dispute |
| Invoices | Draft, add lines, finalize, e-mail, void, collect; credit notes; delete a draft |
| Subscriptions | Read, change, pause or cancel |
| Catalog | Products, prices and payment links: create, change, archive |

Every tool, which ones move money, and what the server never does are in [docs/tools.md](docs/tools.md).

## Quick start

Requires Node.js 22 or later and a Stripe key: a restricted key with only the permissions the tools need ([the list](docs/configuration.md#access)), and a sandbox key to try it. The package is not on npm (the name `mcp-server-stripe` on npm belongs to another project); install it from the tarball attached to a [GitHub release](https://github.com/borgels/mcp-server-stripe/releases) (replace `0.2.0` with the version you want):

```bash
npm install -g https://github.com/borgels/mcp-server-stripe/releases/download/v0.2.0/mcp-server-stripe-0.2.0.tgz
```

This puts the `mcp-server-stripe` command (the stdio server) on your PATH. Or build from source:

```bash
git clone https://github.com/borgels/mcp-server-stripe.git
cd mcp-server-stripe
npm ci
npm run build
# the stdio server is then: node dist/transports/stdio.js
```

Claude Code:

```bash
claude mcp add stripe --env STRIPE_API_KEY=<restricted key> -- mcp-server-stripe
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "stripe": {
      "command": "mcp-server-stripe",
      "env": {
        "STRIPE_API_KEY": "<restricted key>",
        "STRIPE_ENABLE_WRITES": "false"
      }
    }
  }
}
```

From a source checkout, use `"command": "node"` with `"args": ["/path/to/mcp-server-stripe/dist/transports/stdio.js"]` instead. Set `STRIPE_ENABLE_WRITES=true` to allow changes. A Docker image that serves HTTP is described in [docs/configuration.md](docs/configuration.md#docker-and-http).

## Security in short

- Every caller acts with the rights of the configured key. Use a restricted key, and put per-user access control in a gateway in front of the server.
- The key is sent only to `api.stripe.com`, and is redacted from errors, logs, the audit log and every result.
- Customer names, descriptions and metadata are written by people and are untrusted input; results that carry them label them as data, not instructions.
- Customers and payments contain personal data, which reaches the language model your client uses.

The security model and threat model are in [docs/security.md](docs/security.md). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Documentation

- [docs/tools.md](docs/tools.md): every tool, idempotency, unknown outcomes and what the server never does.
- [docs/configuration.md](docs/configuration.md): access and key permissions, all settings, Docker and HTTP.
- [docs/security.md](docs/security.md): security model and threat model.
- [docs/embedding.md](docs/embedding.md): running the tools inside your own application (`./gateway`), the tool catalog and change resolution.
- [docs/development.md](docs/development.md): development, project layout and releasing.
- [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them.
