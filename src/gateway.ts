import { z } from 'zod/v4';
import { UNTRUSTED_CONTENT_NOTE } from './stripe/annotations.js';
import { StripeClient, type StripeClientOptions } from './stripe/client.js';
import {
  isToolDisabled,
  resolveInstancePolicy,
  runInCallScope,
  TOOL_PREFIX,
  type InstancePolicy,
} from './stripe/policy.js';
import { ActAsRefusedError, actAsRefusalInForm, normaliseActAs, type ActAs, type ActAsRefusal } from './act-as.js';
import { ConfigError } from './config-env.js';
import {
  failureMetadata,
  formatUnknownError,
  isOutcomeUnknown,
  redactDeep,
  SecretRedactor,
  vendorRequestId,
  type FailureMetadata,
} from './errors.js';
import { fixedOutputs, withheldResult } from './fallbacks.js';
import { admitsKey, keyRefusedText, leaksSecret, sealedError } from './key-admission.js';
import {
  auditRejectedCall,
  STRIPE_TOOLS,
  executeTool,
  findTool,
  logFieldValue,
  validateCall,
  validateStartupConfig,
  type CallContext,
  type StripeChangeAction,
  type StripeChangeSpec,
  type ToolDefinition,
  type UpstreamOperation,
} from './tools/stripe.js';

/**
 * Embeddable entry point (package export `./gateway`): an embedding host,
 * such as an MCP gateway that does its own per-user authorization, lists
 * `tools` and invokes `callTool`. Tool definitions, input validation,
 * instance policy and audit are shared with the MCP server in
 * src/tools/stripe.ts.
 *
 * One instance per Stripe account (per tenant); several can run in one
 * process. Each instance uses only the key passed to createStripeGateway
 * (never STRIPE_API_KEY or STRIPE_BASE_URL from the environment), sends it
 * only to api.stripe.com, and redacts errors with its own secrets only. The
 * key is a restricted key the customer made, or the access token of a Stripe
 * App the customer installed (OAuth); refreshing that token is the host's job.
 *
 * Instance policy (writes, disabled tools, audit) comes from the host when it
 * passes `policy`: that instance then reads none of STRIPE_ENABLE_WRITES,
 * STRIPE_DISABLED_TOOLS, STRIPE_AUDIT_LOG or STRIPE_ALLOW_CUSTOM_BASE_URL,
 * so two tenants in one process can have different settings. Without
 * `policy` the instance uses the environment, as the MCP server does. Limits
 * (timeouts, retries) are still read from the environment and apply to every
 * instance.
 *
 * What no policy can turn on (see stripeNeverOffered): anything that chooses
 * or changes who gets money (a payout, a transfer, a connected account, a
 * refund sent anywhere but back to the payer), bank details and payment
 * methods, the account's settings, and deleting anything but a draft.
 */

export type { AuditSink, InstancePolicy } from './stripe/policy.js';
export { ACT_AS_REFUSALS, ACT_AS_TEXTS } from './act-as.js';
export type { StripeChangeAction, StripeChangeSpec, StripeLogField, StripeLogFieldType } from './tools/stripe.js';
export { ALLOWED_WRITES, FORBIDDEN_FIELDS, STRIPE_API_VERSION } from './stripe/client.js';
export { OUTCOME_UNKNOWN_TEXT } from './errors.js';

/**
 * What this server never does, whatever the policy, with the reason. No tool
 * exists for these, and the client refuses such a request before it is sent
 * (ALLOWED_WRITES, FORBIDDEN_FIELDS). For a host that lists what is fixed.
 */
export const stripeNeverOffered: ReadonlyArray<{ readonly what: string; readonly reason: string }> = Object.freeze([
  { what: 'Create, cancel or reverse a payout, or choose its destination', reason: 'chooses who gets money' },
  { what: 'Transfers and anything with connected accounts (Connect)', reason: 'chooses who gets money' },
  { what: 'A refund to anyone but the payer (instructions e-mail, customer balance, reversed transfers)', reason: 'chooses who gets money' },
  { what: 'Change bank accounts, cards or payment methods, or payment sources', reason: 'bank details' },
  { what: "Change the customer's credit or cash balance directly", reason: 'moves money outside an invoice or credit note' },
  { what: "Change the account's settings, API keys, webhooks, Treasury or Issuing", reason: 'settings in the system' },
  { what: 'Delete a customer, a finalized invoice, a product or price with history', reason: 'deletes something with history' },
].map(entry => Object.freeze(entry)));

/** The person a call is made for (CallContext.actAs; see src/act-as.ts). */
export type GatewayActAs = ActAs;
/** Why a call was not made as the person: `invalid` actAs, `no_user` in the system, or the key is `not_permitted` to. */
export type GatewayActAsRefusal = ActAsRefusal;

export type GatewayRiskLevel = 'read' | 'write' | 'destructive';
export type GatewayJsonValue = string | number | boolean | null | GatewayJsonValue[] | { [key: string]: GatewayJsonValue };
export type GatewayJsonObject = { [key: string]: GatewayJsonValue };

export interface GatewayToolDefinition {
  name: string;
  title: string;
  description: string;
  riskLevel: GatewayRiskLevel;
  enabledByDefault: boolean;
  inputSchema: GatewayJsonObject;
  /**
   * The fixed form of the tool's answer (MCP outputSchema), as JSON Schema with an object root, when the tool has one.
   * A successful call then returns its data as `structuredContent` in this form, so a host can list the form and check
   * each answer against it. Absent for a tool that passes the vendor's data on as it is.
   */
  outputSchema?: GatewayJsonObject;
}

/**
 * Metadata about a failed call, on an error result whose cause is known: the HTTP status the upstream API answered
 * with, and the vendor's own request id when a response header gives one as a UUID or hex id. For a host that counts
 * failures without reading their text. Never the response body, the vendor's error code or message, or the input.
 */
export type GatewayFailure = FailureMetadata;

export interface GatewayToolResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: GatewayJsonValue;
  isError?: boolean;
  /** On an error result from the upstream API only: its HTTP status and request id (see GatewayFailure). */
  failure?: GatewayFailure;
  /**
   * On an error result only: the call was not made, because it could not be made as the person in `actAs`. The host
   * tells the person in its own words; the text is fixed and never holds the email.
   */
  actAsRefused?: GatewayActAsRefusal;
  /**
   * On an error result only: true when a change may or may not have been carried out (it timed out, the connection
   * dropped, Stripe answered with a 5xx, or the answer could not be read). The text then starts with the fixed
   * OUTCOME_UNKNOWN_TEXT. The server never repeats such a change; a host must not either, and should treat the change
   * as possibly done until it is looked up.
   */
  outcomeUnknown?: true;
}

export type GatewayCallContext = CallContext;

/** Deeply read-only JSON, as found in the frozen tool catalog. */
export type GatewayReadonlyJsonValue =
  | string
  | number
  | boolean
  | null
  | readonly GatewayReadonlyJsonValue[]
  | { readonly [key: string]: GatewayReadonlyJsonValue };

/** One upstream request a tool may make (method and path template relative to the base URL). */
export type GatewayUpstreamOperation = Readonly<UpstreamOperation>;

/** A tool catalog entry: the gateway definition plus the upstream requests the tool may make. */
export interface GatewayToolCatalogEntry {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly riskLevel: GatewayRiskLevel;
  readonly enabledByDefault: boolean;
  readonly inputSchema: { readonly [key: string]: GatewayReadonlyJsonValue };
  /** The fixed form of the tool's answer, when it has one (see GatewayToolDefinition.outputSchema). */
  readonly outputSchema?: { readonly [key: string]: GatewayReadonlyJsonValue };
  readonly upstream: readonly GatewayUpstreamOperation[];
  /**
   * True when the tool can read more than its name says (anything in the
   * system, chosen by the input). A host that grants tools per role gives a
   * broad tool only to roles that may read everything. From the tool table
   * (`broad`), false unless a tool declares it.
   */
  readonly broad: boolean;
  /**
   * True for a tool that moves money or releases money held for the account (a refund, a capture, a cancelled
   * authorization, an invoice collected now, a credit note that can refund, an accepted dispute). From the tool's
   * `change.movesMoney`. No tool, money or not, can choose or change who gets the money.
   */
  readonly movesMoney: boolean;
  /**
   * The same as movesMoney, under the name hosts built from the server template read. Whether a person confirms a
   * change is the host's decision; this server asks for no confirmation.
   */
  readonly requiresConfirmation: boolean;
  /**
   * Write tools only: what the change does, for a host that logs a change before it is sent. `logFields` are the
   * input fields that identify it, each with the one type its value must have (Stripe ids, amounts, currencies,
   * flags, words from fixed lists and the names of given fields in clear; never names, e-mail addresses or free
   * text). resolveStripeChange returns their values.
   */
  readonly change?: StripeChangeSpec;
}

/** What a write tool call will change, resolved from its input before anything is sent. */
export interface StripeChange {
  readonly tool: string;
  readonly action: StripeChangeAction;
  readonly record: string;
  readonly movesMoney: boolean;
  /**
   * The values of the tool's `logFields` that are present and have their field's type. A value of the wrong type is
   * left out, so a name or a free text can never reach the values.
   */
  readonly values: Readonly<Record<string, string | number | boolean>>;
}

export type StripeChangeResolution = { readonly ok: true; readonly change: StripeChange } | { readonly ok: false; readonly reason: string };

/**
 * Resolves what a write tool call will change, for a host that logs the change before the call runs: the action, the
 * record kind, whether it moves money, and the values of the tool's `logFields`. Refuses read tools, unknown tools and
 * invalid input, as callTool does.
 */
export function resolveStripeChange(
  toolName: string,
  input: GatewayJsonObject = {},
  options: { redactor?: SecretRedactor } = {},
): StripeChangeResolution {
  const name = typeof toolName === 'string' ? toolName.trim() : '';
  const tool = name ? findTool(`${TOOL_PREFIX}${stripPrefix(name)}`) : undefined;
  if (!tool) return { ok: false, reason: 'Unsupported Stripe gateway tool.' };
  if (!tool.change) return { ok: false, reason: `${stripPrefix(tool.name)} is not a write tool.` };
  const valid = validateCall(tool, input);
  if (!valid.ok) return { ok: false, reason: `Invalid input for ${stripPrefix(tool.name)}.` };
  const values: Record<string, string | number | boolean> = {};
  for (const field of tool.change.logFields) {
    const value = logFieldValue(field.type, field.type === 'fields' ? valid.data : valid.data[field.name]);
    if (value === undefined) continue;
    // A secret put in a field by mistake never reaches the host's log.
    if (options.redactor && leaksSecret(String(value), options.redactor)) continue;
    values[field.name] = value;
  }
  return {
    ok: true,
    change: Object.freeze({
      tool: stripPrefix(tool.name),
      action: tool.change.action,
      record: tool.change.record,
      movesMoney: tool.change.movesMoney,
      values: Object.freeze(values),
    }),
  };
}

export interface StripeGatewayOptions extends Omit<StripeClientOptions, 'apiKey' | 'baseUrl' | 'credentialEnv'> {
  /**
   * The secret of this instance: a restricted key or a secret key of the Stripe account, or the OAuth access token
   * of the Stripe App installed on it. Required; never read from the environment. Sent only to api.stripe.com.
   */
  apiKey: string;
  /**
   * API base URL. Default https://api.stripe.com; under a host's policy only that host (or a loopback address, for a
   * local mock) is accepted. Never read from the environment.
   */
  baseUrl?: string;
  /**
   * Instance policy from the host. When given, the instance reads no policy
   * or audit variables from the environment (see InstancePolicy). A host
   * serving several tenants should always pass it.
   */
  policy?: InstancePolicy;
}

/**
 * JSON Schema for a gateway tool's input or answer, derived from the tool's zod schema.
 * `format` is dropped: validators such as Ajv reject unknown formats in
 * strict mode unless format plugins are installed, and zod already checks
 * these values when the call runs.
 */
function toGatewayJsonSchema(schemaOf: z.ZodObject, io: 'input' | 'output' = 'input'): GatewayJsonObject {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(schemaOf, {
    io,
    override: ctx => {
      delete (ctx.jsonSchema as Record<string, unknown>).format;
    },
  }) as Record<string, unknown>;
  return schema as GatewayJsonObject;
}

function stripPrefix(name: string): string {
  return name.startsWith(TOOL_PREFIX) ? name.slice(TOOL_PREFIX.length) : name;
}

function toGatewayDefinition(tool: ToolDefinition): GatewayToolDefinition {
  return {
    name: stripPrefix(tool.name),
    title: tool.title,
    description: tool.description,
    riskLevel: tool.annotations.readOnlyHint ? 'read' : tool.annotations.destructiveHint ? 'destructive' : 'write',
    enabledByDefault: tool.annotations.readOnlyHint,
    inputSchema: toGatewayJsonSchema(tool.inputSchema),
    ...(tool.outputSchema ? { outputSchema: toGatewayJsonSchema(tool.outputSchema, 'output') } : {}),
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    for (const entry of Object.values(value)) {
      deepFreeze(entry);
    }
    Object.freeze(value);
  }
  return value;
}

/** All tools, as gateway definitions (names without the prefix). */
export const stripeGatewayTools: GatewayToolDefinition[] = STRIPE_TOOLS.map(toGatewayDefinition);

/**
 * The tool catalog: every tool with its gateway definition and the upstream
 * requests it may make. Generated from the same tool table as the MCP server
 * and `stripeGatewayTools`, and deeply frozen. Hosts can use it to build
 * their own permission model without creating a gateway instance.
 */
export const stripeToolCatalog: readonly GatewayToolCatalogEntry[] = deepFreeze(
  STRIPE_TOOLS.map(tool => ({
    ...toGatewayDefinition(tool),
    upstream: tool.upstream.map(operation => ({ ...operation })),
    broad: tool.broad === true,
    movesMoney: tool.change?.movesMoney === true,
    requiresConfirmation: tool.change?.movesMoney === true,
    ...(tool.change ? { change: { ...tool.change, logFields: tool.change.logFields.map(field => ({ ...field })) } } : {}),
  })),
);

function requiredCredential(options: StripeGatewayOptions, name: 'apiKey' | 'baseUrl'): string | undefined {
  const value: unknown = (options as Partial<StripeGatewayOptions> | undefined)?.[name];
  if (name === 'baseUrl' && value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ConfigError(
      `createStripeGateway requires options.${name}. Embedded instances do not read credentials from the environment.`,
    );
  }
  // Key admission (src/key-admission.ts): printable ASCII of 16 characters or more, sharing no piece with any text of
  // ours. Checked before anything is built from the key; the refusal is a fixed text that holds no piece of it.
  if (name === 'apiKey' && !admitsKey(value.trim())) {
    throw new ConfigError(keyRefusedText(value.trim()));
  }
  return value.trim();
}

/**
 * Create one gateway instance for one Stripe account. `apiKey` is required
 * and is the only credential the instance uses; a missing key fails here.
 */
export function createStripeGateway(options: StripeGatewayOptions) {
  let apiKey: string | undefined;
  let guard: SecretRedactor | undefined;
  // What the host gave, admitted or not: every error is masked against it.
  const given: unknown = (options as Partial<StripeGatewayOptions> | undefined)?.apiKey;
  const secrets = typeof given === 'string' ? [given, given.trim()] : [];
  try {
    // Admission first, before a redactor is built from the key.
    apiKey = requiredCredential(options, 'apiKey') as string;
    guard = new SecretRedactor().addSecret(apiKey);
    // The fixed outputs of the sink check (src/fallbacks.ts) must hold no piece of the key.
    if (leaksSecret(fixedOutputs(), guard)) {
      throw new ConfigError(keyRefusedText(apiKey));
    }
    const gateway = buildGateway(options, apiKey);
    // The tool list leaves the gateway as it is: a key that shares a piece with it is refused.
    if (leaksSecret(gateway.tools, guard)) {
      throw new ConfigError(keyRefusedText(apiKey));
    }
    return gateway;
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    let message = raw;
    if (guard && apiKey !== undefined) {
      // Redacted, then checked whole as the very last step: a message that still holds a piece of the key becomes
      // the fixed refusal.
      message = guard.redact(raw);
      if (leaksSecret(message, guard)) message = keyRefusedText(apiKey);
    }
    // A fresh error in final form (src/key-admission.ts, sealedError): no cause, a stack without frames, and name,
    // message and stack masked against the key. Then the sink check on the finished object.
    const final = sealedError(error instanceof ConfigError ? new ConfigError(message) : new Error(message), ...secrets);
    if (guard && apiKey !== undefined && leaksSecret(final, guard)) {
      throw sealedError(new ConfigError(keyRefusedText(apiKey)), ...secrets);
    }
    throw final;
  }
}

function buildGateway(options: StripeGatewayOptions, apiKey: string) {
  const baseUrl = requiredCredential(options, 'baseUrl');
  const { policy: hostPolicy, ...clientOptions } = options;
  const policy =
    hostPolicy === undefined ? undefined : resolveInstancePolicy(hostPolicy, STRIPE_TOOLS.map(tool => tool.name));
  if (policy === undefined) {
    // In a scope of its own: a gateway created from inside another instance's call (its audit sink or its fetch)
    // validates against the environment, never against that instance's policy.
    runInCallScope({}, () => validateStartupConfig());
  }
  const client = new StripeClient({
    ...clientOptions,
    apiKey,
    baseUrl,
    credentialEnv: {},
    // Under a host's policy nothing is read from the environment, this switch included.
    ...(policy ? { allowCustomBaseUrl: clientOptions.allowCustomBaseUrl ?? false } : {}),
  });
  const redactor: SecretRedactor = client.redactor;
  // Every call in a scope of its own, with or without a host policy: a call made from inside another
  // instance's call (its audit sink or its fetch) never runs under that instance's policy, sink or redactor.
  const underPolicy = <T>(work: () => T, actAs?: Readonly<ActAs>): T =>
    runInCallScope({ ...(policy ? { policy } : {}), redactor, ...(actAs ? { actAs } : {}) }, work);

  return {
    /** resolveStripeChange bound to this instance: a value that holds a piece of this instance's key is left out. */
    resolveChange(toolName: string, input: GatewayJsonObject = {}): StripeChangeResolution {
      return resolveStripeChange(toolName, input, { redactor });
    },
    /** Tools enabled on this instance (the policy's or STRIPE_DISABLED_TOOLS' disabled tools are left out). */
    tools: underPolicy(() => stripeGatewayTools.filter(tool => !isToolDisabled(tool.name))),
    callTool(toolName: string, input: GatewayJsonObject = {}, context?: GatewayCallContext): Promise<GatewayToolResult> {
      // The whole result, text and data (keys included, numbers by their string form), with this instance's secrets
      // redacted: upstream data can echo the key, and so can an error. Redacted first, as data and depth-limited, and
      // only then copied as JSON, so no key is serialised and no deep value can exhaust the stack.
      // The person to act as, checked before anything else: a malformed one refuses the call, so it never runs as the
      // key's own user by mistake. The refusal goes through the same redaction and sink check as every other result.
      let actAs: Readonly<ActAs> | undefined;
      let invalid = false;
      try {
        actAs = normaliseActAs(context?.actAs);
      } catch {
        invalid = true;
      }
      return underPolicy(() =>
        (invalid ? Promise.resolve(actAsRefused('invalid')) : runCall(toolName, input, context)).then(
          // A second pass covers what the first one inserted (the depth placeholder). Then the sink check, as the very
          // last step: a result that holds a piece of the key anywhere, outer fields included, is withheld whole.
          result => {
            // The data also goes into the text, built from this final, redacted copy, so the sink check covers it.
            const final = withDataInText(
              inOutputForm(
                toolName,
                withFailureInForm(
                  JSON.parse(JSON.stringify(redactDeep(redactDeep(result, redactor), redactor))) as GatewayToolResult,
                ),
              ),
            );
            if (!leaksSecret(final, redactor)) return final;
            // Withheld whole, but a host still learns that the change may have been carried out.
            return final.outcomeUnknown === true ? { ...withheldResult(), outcomeUnknown: true as const } : withheldResult();
          },
        ),
      actAs);
    },
  };

  async function runCall(
    toolName: string,
    input: GatewayJsonObject,
    context: GatewayCallContext | undefined,
  ): Promise<GatewayToolResult> {
    try {
      const name = typeof toolName === 'string' ? toolName.trim() : '';
      const tool = name ? findTool(`${TOOL_PREFIX}${stripPrefix(name)}`) : undefined;
      if (!tool) {
        // Redacted before it is cut short: a cut key would no longer match the redactor.
        const reason = `Unsupported Stripe gateway tool: ${redactor.redact(String(toolName)).slice(0, 100)}`;
        await auditRejectedCall(String(toolName), input, reason, context);
        return errorResult(redactor.redact(reason));
      }

      const parsed = tool.inputSchema.safeParse(input ?? {});
      if (!parsed.success) {
        const reason = `Invalid input for ${name}: ${z.prettifyError(parsed.error)}`;
        await auditRejectedCall(tool.name, input, 'invalid input', context);
        return errorResult(redactor.redact(reason));
      }

      const data = await executeTool(tool, client, parsed.data as Record<string, unknown>, context ?? undefined);
      const text = tool.returnsUpstreamContent ? `${tool.summary} ${UNTRUSTED_CONTENT_NOTE}` : tool.summary;
      return jsonResult(text, data);
    } catch (error) {
      if (error instanceof ActAsRefusedError) return actAsRefused(error.refusal);
      const result = errorResult(formatUnknownError(error, redactor), failureMetadata(error));
      return isOutcomeUnknown(error) ? { ...result, outcomeUnknown: true } : result;
    }
  }
}

/**
 * A tool with a fixed answer form gives its data only in that form, checked on the final, redacted copy (redaction can
 * change a value): an answer that does not fit is replaced by a fixed error without the data.
 */
function inOutputForm(toolName: string, result: GatewayToolResult): GatewayToolResult {
  if (result.isError || result.structuredContent === undefined) return result;
  const name = typeof toolName === 'string' ? toolName.trim() : '';
  const tool = name ? findTool(`${TOOL_PREFIX}${stripPrefix(name)}`) : undefined;
  if (!tool?.outputSchema || tool.outputSchema.safeParse(result.structuredContent).success) return result;
  return errorResult(GATEWAY_OUTPUT_NOT_IN_FORM);
}

/** The answer of a tool with a fixed form did not fit it; the data is not given (nothing was changed: these only read). */
export const GATEWAY_OUTPUT_NOT_IN_FORM =
  "The call succeeded, but the answer did not match the tool's declared output form, so it is not given. Do not repeat the call.";

/** A call not made as the person: our fixed text and the refusal, nothing else. */
function actAsRefused(refusal: ActAsRefusal): GatewayToolResult {
  return { ...errorResult(new ActAsRefusedError(refusal).message), actAsRefused: refusal };
}

/** One gateway instance, as returned by createStripeGateway. */
export type StripeGateway = ReturnType<typeof createStripeGateway>;

/** The data as it came; callTool redacts it and only then copies it as JSON. */
function jsonResult(text: string, structuredContent: unknown): GatewayToolResult {
  return {
    content: [{ type: 'text', text }],
    structuredContent: (structuredContent ?? null) as GatewayJsonValue,
  };
}

/**
 * The redacted data, also as compact JSON in the text block after the summary, as the MCP spec asks of a tool
 * that returns structured content: many clients read only the text. Built from the final, redacted copy, so the
 * text holds exactly `structuredContent` and nothing more. Error results have no data and are left as they are.
 */
function withDataInText(result: GatewayToolResult): GatewayToolResult {
  if (result.isError || result.structuredContent === undefined) return result;
  const [first, ...rest] = result.content;
  const summary = first?.text ?? '';
  return {
    ...result,
    content: [{ type: 'text', text: `${summary}\n\n${JSON.stringify(result.structuredContent)}` }, ...rest],
  };
}

function errorResult(text: string, failure?: GatewayFailure): GatewayToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text }],
    ...(failure ? { failure } : {}),
  };
}

/**
 * The failure metadata as it must be after redaction: on an error result only, a status of 100-599 and a request id
 * still in the form of one (redaction can have changed it). Anything else is dropped, never passed on.
 */
function withFailureInForm(result: GatewayToolResult): GatewayToolResult {
  const { failure, actAsRefused: refusal, outcomeUnknown, ...withoutRefusal } = result;
  // The refusal stays only on an error result, and only as one of ours.
  const kept = result.isError ? actAsRefusalInForm(refusal) : undefined;
  const refused: GatewayToolResult = kept ? { ...withoutRefusal, actAsRefused: kept } : withoutRefusal;
  // The outcome-unknown mark stays only on an error result, and only as `true`.
  const rest: GatewayToolResult = result.isError && outcomeUnknown === true ? { ...refused, outcomeUnknown: true } : refused;
  if (!result.isError || failure === undefined || failure === null || typeof failure !== 'object') return rest;
  const status = failure.httpStatus;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) return rest;
  const requestId = vendorRequestId(failure.requestId);
  return { ...rest, failure: requestId === undefined ? { httpStatus: status } : { httpStatus: status, requestId } };
}
