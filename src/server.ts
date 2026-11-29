import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StripeClient, type StripeClientOptions } from './stripe/client.js';
import { registerTools } from './tools/stripe.js';
import { PACKAGE_VERSION } from './version.js';

export interface CreateServerOptions {
  client?: StripeClient;
  clientOptions?: StripeClientOptions;
}

let defaultClient: StripeClient | undefined;

/**
 * Process-wide client built from the environment. Sharing it means the
 * outbound concurrency limit applies across all sessions, also when a server
 * instance is created per HTTP request.
 */
export function getDefaultClient(): StripeClient {
  defaultClient ??= new StripeClient();
  return defaultClient;
}

export function createServer(options: CreateServerOptions = {}): McpServer {
  const server = new McpServer({
    name: 'stripe',
    version: PACKAGE_VERSION,
  });

  const client =
    options.client ?? (options.clientOptions ? new StripeClient(options.clientOptions) : getDefaultClient());
  registerTools(server, client);

  return server;
}
