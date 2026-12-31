export type GatewayWireApi = 'anthropic-messages' | 'responses';

export interface ExtractedGatewayCost {
  lastEventType?: string;
  gatewayCostUsd?: number;
  gatewayGenerationId?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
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

export class GatewayCostExtractor {
  private readonly wireApi: GatewayWireApi;
  private accumulated: ExtractedGatewayCost = {};

  constructor(wireApi: GatewayWireApi) {
    this.wireApi = wireApi;
  }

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

  get result(): ExtractedGatewayCost {
    return { ...this.accumulated };
  }

  private observeAnthropicMessages(event: JsonRecord): void {
    if (event['type'] === 'message_start') {
      const message = event['message'];
      if (isRecord(message)) {
        const model = asString(message['model']);
        if (model) this.accumulated.modelVersion = model;
      }
      return;
    }

    if (event['type'] !== 'message_delta') return;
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

export function extractGatewayCost(
  wireApi: GatewayWireApi,
  events: readonly unknown[],
): ExtractedGatewayCost {
  const extractor = new GatewayCostExtractor(wireApi);
  for (const event of events) extractor.observe(event);
  return extractor.result;
}
