/** Internal proxy discriminator; model configuration never carries this. */
export type GatewayWireApi = 'anthropic-messages' | 'responses';

/**
 * Authoritative per-call cost + token usage captured inline from a streamed
 * gateway response. Costs are USD as reported by the Vercel AI Gateway.
 *
 * Cost capture is best-effort: when the gateway omits cost data we still return
 * whatever token usage we observed so the caller can reconcile out-of-band
 * rather than billing zero (CAN-771 / CAN-772).
 */
export interface ExtractedGatewayCost {
  /** Last nonempty JSON event type observed; diagnostics only, never persisted. */
  lastEventType?: string;
  /** Gateway-reported cost in USD for the call. Undefined when absent inline. */
  gatewayCostUsd?: number;
  /** Vercel generation identity, never the provider-specific message ID. */
  gatewayGenerationId?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  /** Model identifier echoed by the gateway, when present. */
  modelVersion?: string;
}

export function isGatewayGenerationId(value: unknown): value is string {
  return (
    typeof value === 'string' && /^gen_[0-9A-HJKMNP-TV-Z]{26}$/.test(value)
  );
}

interface JsonRecord {
  [key: string]: unknown;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

/**
 * Parse a USD cost that the gateway reports as either a number or a numeric
 * string (the live Vercel AI Gateway sends `provider_metadata.gateway.cost`
 * and `usage.gateway_cost` as strings, e.g. `"0.0000184"`).
 */
function asNumericValue(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Read the gateway-reported cost from `provider_metadata.gateway`, the inline
 * location for both `anthropic-messages` and `responses` wire APIs.
 *
 * Prefer `gatewayCost` — the all-in amount UD is charged by the gateway
 * (inference + surcharge + reporting-tag write) — so the user is billed the
 * full cost UD pays rather than the raw inference `cost`. Fall back to `cost`
 * when the gateway does not emit `gatewayCost`.
 */
/**
 * The `gateway` block, under either spelling of its container.
 *
 * The snake_case `provider_metadata` is the verified shape for the STREAMING
 * `anthropic-messages` and `responses` wire APIs. The non-streaming
 * OpenAI-compatible `/chat/completions` surface is a different response shape
 * and has not been confirmed against a live gateway response, so the camelCase
 * spelling is accepted too. The cost of being wrong is asymmetric: an extra
 * property lookup versus every digest reading no cost at all, writing
 * `MISSING_GATEWAY_COST`, and billing $0 — a silent, total failure of the thing
 * this module exists to do.
 */
function readGatewayBlock(event: JsonRecord): JsonRecord | undefined {
  const container = event['provider_metadata'] ?? event['providerMetadata'];
  if (!isRecord(container)) return undefined;
  const gateway = container['gateway'];
  return isRecord(gateway) ? gateway : undefined;
}

function readGatewayProviderCost(event: JsonRecord): number | undefined {
  const gateway = readGatewayBlock(event);
  if (gateway === undefined) return undefined;
  return (
    asNumericValue(gateway['gatewayCost']) ?? asNumericValue(gateway['cost'])
  );
}

/**
 * Read the authoritative all-in USD cost from a non-streaming completion.
 *
 * The preference order is ALL-IN FIRST ACROSS BOTH CONTAINERS, not
 * container-by-container. Trying the whole `gateway` block before looking at
 * `usage` meant a response carrying both `gateway.cost` (raw inference) and
 * `usage.gateway_cost` (all-in) billed the SMALLER figure — the opposite of
 * what the `readGatewayProviderCost` doc above promises, and a silent
 * under-charge of the surcharge and reporting-tag write UD actually pays for.
 * The raw-inference `cost` fallbacks stay last, in the same relative order.
 */
export function readGatewayCostUsdFromCompletion(
  payload: unknown,
): number | undefined {
  if (!isRecord(payload)) return undefined;
  const gateway = readGatewayBlock(payload) ?? {};
  const usageRecord = payload['usage'];
  const usage = isRecord(usageRecord) ? usageRecord : {};
  return (
    asNumericValue(gateway['gatewayCost']) ??
    asNumericValue(usage['gateway_cost']) ??
    asNumericValue(usage['gatewayCost']) ??
    asNumericValue(gateway['cost']) ??
    asNumericValue(usage['cost'])
  );
}

/**
 * Stateful accumulator that observes streamed wire-API events and extracts the
 * authoritative cost + usage once the terminal event arrives.
 *
 * Usage: feed each parsed SSE data object via {@link observe}; read
 * {@link result} after the stream ends.
 */
export class GatewayCostExtractor {
  private readonly wireApi: GatewayWireApi;
  private accumulated: ExtractedGatewayCost = {};

  constructor(wireApi: GatewayWireApi) {
    this.wireApi = wireApi;
  }

  /** Feed one parsed streamed event object. */
  observe(event: unknown): void {
    if (!isRecord(event)) return;
    const eventType = asString(event['type']);
    if (eventType) this.accumulated.lastEventType = eventType;
    for (const candidate of [event, event['response'], event['message']]) {
      if (!isRecord(candidate)) continue;
      const gateway = readGatewayBlock(candidate);
      const id =
        gateway?.['generationId'] ??
        gateway?.['generation_id'] ??
        candidate['id'];
      if (isGatewayGenerationId(id) && !this.accumulated.gatewayGenerationId) {
        this.accumulated.gatewayGenerationId = id;
      }
    }
    switch (this.wireApi) {
      case 'anthropic-messages':
        this.observeAnthropicMessages(event);
        break;
      case 'responses':
        this.observeResponses(event);
        break;
    }
  }

  /** Authoritative cost + usage captured so far. */
  get result(): ExtractedGatewayCost {
    return { ...this.accumulated };
  }

  private observeAnthropicMessages(event: JsonRecord): void {
    // The model identifier rides on the opening `message_start` event
    // (`message.model`); it is absent from the terminal `message_delta`. ECW's
    // deduct endpoint requires `modelVersion`, so capture it here.
    if (event['type'] === 'message_start') {
      const message = event['message'];
      if (isRecord(message)) {
        const model = asString(message['model']);
        if (model) this.accumulated.modelVersion = model;
      }
      return;
    }

    if (event['type'] !== 'message_delta') return;
    // Cost rides on `provider_metadata.gateway.cost` on the final
    // `message_delta` (the event right before an empty `message_stop`).
    const cost = readGatewayProviderCost(event);
    if (cost !== undefined) this.accumulated.gatewayCostUsd = cost;

    const usage = event['usage'];
    if (isRecord(usage)) {
      this.mergeUsage({
        inputTokens: asNumber(usage['input_tokens']),
        outputTokens: asNumber(usage['output_tokens']),
        cacheReadInputTokens: asNumber(usage['cache_read_input_tokens']),
        cacheCreationInputTokens: asNumber(
          usage['cache_creation_input_tokens'],
        ),
      });
    }
  }

  private observeResponses(event: JsonRecord): void {
    if (event['type'] !== 'response.completed') return;
    const response = event['response'];
    const responseRecord = isRecord(response) ? response : event;

    // Cost rides on `provider_metadata.gateway.cost` on the terminal
    // `response.completed`. It may live on the event or the nested response.
    const cost =
      readGatewayProviderCost(event) ?? readGatewayProviderCost(responseRecord);
    if (cost !== undefined) this.accumulated.gatewayCostUsd = cost;

    const model = asString(responseRecord['model']);
    if (model) this.accumulated.modelVersion = model;

    const usage = responseRecord['usage'];
    if (isRecord(usage)) {
      const cachedDetails = usage['input_tokens_details'];
      const cacheRead = isRecord(cachedDetails)
        ? asNumber(cachedDetails['cached_tokens'])
        : undefined;
      this.mergeUsage({
        inputTokens: asNumber(usage['input_tokens']),
        outputTokens: asNumber(usage['output_tokens']),
        cacheReadInputTokens: cacheRead,
      });
    }
  }

  private mergeUsage(usage: Partial<ExtractedGatewayCost>): void {
    if (usage.inputTokens !== undefined)
      this.accumulated.inputTokens = usage.inputTokens;
    if (usage.outputTokens !== undefined)
      this.accumulated.outputTokens = usage.outputTokens;
    if (usage.cacheReadInputTokens !== undefined)
      this.accumulated.cacheReadInputTokens = usage.cacheReadInputTokens;
    if (usage.cacheCreationInputTokens !== undefined)
      this.accumulated.cacheCreationInputTokens =
        usage.cacheCreationInputTokens;
  }
}

/**
 * Convenience one-shot extractor: feed an array of already-parsed streamed
 * events and get the captured cost. Mainly used by tests and non-streaming
 * reconciliation paths.
 */
export function extractGatewayCost(
  wireApi: GatewayWireApi,
  events: readonly unknown[],
): ExtractedGatewayCost {
  const extractor = new GatewayCostExtractor(wireApi);
  for (const event of events) extractor.observe(event);
  return extractor.result;
}
