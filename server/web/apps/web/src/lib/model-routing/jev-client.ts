import type { AutoModelRoutingRequestV1 } from '@canopy/protocol/model-routing';
import { isGatewayGenerationId } from '@/lib/llm-proxy/cost-extractor';

const JEV_MODEL = 'typesafe-ai/jev';
const DEFAULT_GATEWAY_BASE_URL = 'https://ai-gateway.vercel.sh/v1';
const JEV_TIMEOUT_MS = 2_500;

const MODEL_ROUTING_INSTRUCTIONS =
  'Choose the least expensive available model likely to complete the next turn reliably. Consider the current task, execution constraints, requested thinking effort, speed preference, workspace kind, and whether the turn is planning or executing. Prefer fast models for routine or focused work, balanced models for normal coding and tool use, and the most capable model for broad refactors, difficult debugging, ambiguous architecture, or high-stakes reasoning.';

export interface JevModelChoiceResult {
  modelId: string;
  selectedProbability?: number;
  typesafeConfidence?: number;
  gatewayGenerationId?: string;
  inputTokens?: number;
  costUsd?: number;
}

export type JevEvaluationEvidence = Omit<JevModelChoiceResult, 'modelId'>;

/** A terminal evaluator response that still carries billable Gateway evidence. */
export class JevEvaluationError extends Error {
  constructor(
    message: string,
    readonly evidence: JevEvaluationEvidence = {},
  ) {
    super(message);
    this.name = 'JevEvaluationError';
  }
}

/** The evaluator failed before issuing any request that the Gateway could bill. */
export class JevRequestNotSentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JevRequestNotSentError';
  }
}

export interface JevClientOptions {
  apiKey?: string;
  fetcher?: typeof fetch;
  gatewayBaseUrl?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function probability(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
    ? value
    : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  return Number.isInteger(value) && (value as number) >= 0
    ? (value as number)
    : undefined;
}

function gatewayBaseUrl(options: JevClientOptions): string {
  const e2eBaseUrl =
    process.env.NODE_ENV !== 'production' &&
    process.env.CANOPY_PORTAL_E2E === '1'
      ? process.env.CANOPY_PORTAL_E2E_MODEL_ROUTING_GATEWAY_BASE_URL?.trim()
      : undefined;
  return (
    options.gatewayBaseUrl ??
    e2eBaseUrl ??
    process.env.AI_GATEWAY_BASE_URL?.trim() ??
    DEFAULT_GATEWAY_BASE_URL
  ).replace(/\/+$/, '');
}

function evidenceFromPayload(
  payloadRecord: Record<string, unknown>,
): JevEvaluationEvidence {
  const providerMetadata = isRecord(payloadRecord.providerMetadata)
    ? payloadRecord.providerMetadata
    : undefined;
  const gateway =
    providerMetadata && isRecord(providerMetadata.gateway)
      ? providerMetadata.gateway
      : undefined;
  const typesafe =
    providerMetadata && isRecord(providerMetadata.typesafe)
      ? providerMetadata.typesafe
      : undefined;
  const confidence = probability(typesafe?.confidence);
  const generationId = gateway?.generationId;
  const usage = isRecord(payloadRecord.usage) ? payloadRecord.usage : undefined;
  const inputTokens = positiveInteger(usage?.inputTokens);
  const costUsd = nonNegativeNumber(gateway?.gatewayCost ?? gateway?.cost);
  return {
    ...(confidence === undefined ? {} : { typesafeConfidence: confidence }),
    ...(isGatewayGenerationId(generationId)
      ? { gatewayGenerationId: generationId }
      : {}),
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(costUsd === undefined ? {} : { costUsd }),
  };
}

export async function evaluateModelChoice(
  request: AutoModelRoutingRequestV1,
  options: JevClientOptions = {},
): Promise<JevModelChoiceResult> {
  const e2eApiKey =
    process.env.NODE_ENV !== 'production' &&
    process.env.CANOPY_PORTAL_E2E === '1'
      ? process.env.CANOPY_PORTAL_E2E_MODEL_ROUTING_GATEWAY_API_KEY?.trim()
      : undefined;
  const apiKey =
    options.apiKey ?? e2eApiKey ?? process.env.AI_GATEWAY_API_KEY?.trim();
  if (!apiKey) {
    throw new JevRequestNotSentError('AI_GATEWAY_API_KEY is not set');
  }

  const choiceToModel = new Map<string, string>();
  const criteria = Object.fromEntries(
    request.candidates.map((candidate, index) => {
      const choice = `m${index}`;
      choiceToModel.set(choice, candidate.modelId);
      return [choice, `${candidate.label}: ${candidate.description}`];
    }),
  );
  // Deliberately never tell Jev which model is current: naming it anchors the
  // choice toward that model (~0.4 probability regardless of instructions),
  // which blocks upgrades from a cheap model. Switch cost is enforced after
  // the answer instead, by shouldKeepCurrentModelForCache on the server.
  const body = {
    model: JEV_MODEL,
    state: {
      prompt: request.state.prompt,
      recentConversation: request.state.recentMessages,
      attachmentCounts: request.state.attachmentCounts,
      mode: request.state.mode,
    },
    questions: {
      model: {
        type: 'choice',
        instructions: MODEL_ROUTING_INSTRUCTIONS,
        criteria,
      },
    },
    providerOptions: {
      gateway: { zeroDataRetention: true, only: ['typesafe-ai'] },
    },
  };

  const response = await (options.fetcher ?? fetch)(
    `${gatewayBaseUrl(options)}/evaluate`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(JEV_TIMEOUT_MS),
      redirect: 'error',
    },
  );
  if (!response.ok) {
    throw new Error(`Jev evaluation failed (${response.status})`);
  }

  const payload: unknown = await response.json();
  const payloadRecord = isRecord(payload) ? payload : {};
  const evidence = evidenceFromPayload(payloadRecord);
  const answer = isRecord(payloadRecord.answers)
    ? payloadRecord.answers.model
    : undefined;
  if (!isRecord(answer) || answer.type !== 'choice') {
    throw new JevEvaluationError('Jev returned an invalid answer', evidence);
  }
  const choice = typeof answer.choice === 'string' ? answer.choice : undefined;
  const modelId = choice === undefined ? undefined : choiceToModel.get(choice);
  const probabilities = isRecord(answer.probabilities)
    ? answer.probabilities
    : undefined;
  const selectedProbability =
    choice === undefined || probabilities === undefined
      ? undefined
      : probability(probabilities[choice]);
  if (
    !modelId ||
    (probabilities !== undefined && selectedProbability === undefined)
  ) {
    throw new JevEvaluationError('Jev returned an invalid answer', evidence);
  }

  return {
    modelId,
    ...(selectedProbability === undefined ? {} : { selectedProbability }),
    ...evidence,
  };
}
