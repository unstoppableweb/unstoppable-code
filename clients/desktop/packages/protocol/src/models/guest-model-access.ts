export interface GuestAllowedModel {
  readonly id: string;
  readonly gatewayId: string;
  readonly label: string;
}

export const GUEST_ALLOWED_MODELS: readonly GuestAllowedModel[] = [
  {
    id: 'gpt-6-luna',
    gatewayId: 'openai/gpt-6-luna',
    label: 'GPT 6 Luna',
  },
  {
    id: 'gpt-5.6-luna',
    gatewayId: 'openai/gpt-5.6-luna',
    label: 'GPT 5.6 Luna',
  },
  {
    id: 'deepseek-v4-pro',
    gatewayId: 'deepseek/deepseek-v4-pro',
    label: 'DeepSeek V4 Pro',
  },
  {
    id: 'claude-haiku-5.5',
    gatewayId: 'anthropic/claude-haiku-5.5',
    label: 'Claude Haiku 5.5',
  },
] as const;

export const GUEST_DEFAULT_MODEL_ID = 'gpt-6-luna';

const GUEST_ALLOWED_MODEL_SPELLINGS: ReadonlySet<string> = new Set(
  GUEST_ALLOWED_MODELS.flatMap((model) => [model.id, model.gatewayId]),
);

export function isGuestAllowedModelId(modelId: unknown): boolean {
  if (typeof modelId !== 'string') return false;
  return GUEST_ALLOWED_MODEL_SPELLINGS.has(modelId.trim().toLowerCase());
}

export function resolveGuestAllowedModelForGatewayId(
  gatewayId: unknown,
): GuestAllowedModel | undefined {
  if (typeof gatewayId !== 'string') return undefined;

  const [vendor, model, ...extraSegments] = gatewayId
    .trim()
    .toLowerCase()
    .split('/');
  if (!vendor || !model || extraSegments.length > 0) return undefined;

  return GUEST_ALLOWED_MODELS.find(
    (candidate) => candidate.gatewayId.split('/')[0] === vendor,
  );
}

export function formatGuestAllowedModelLabels(): string {
  const labels = GUEST_ALLOWED_MODELS.map((model) => model.label);
  if (labels.length === 0) return '';
  if (labels.length === 1) return labels[0];
  return `${labels.slice(0, -1).join(', ')} or ${labels[labels.length - 1]}`;
}
