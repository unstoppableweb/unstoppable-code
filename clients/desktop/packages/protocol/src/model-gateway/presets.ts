import { normalizeModelGatewayBaseUrl } from '../canopy-server';

export type AiGatewayPresetId =
  | 'openrouter'
  | 'vercel'
  | 'requesty'
  | 'ibm-bob'
  | 'litellm';

export const AI_GATEWAY_KINDS = ['ibm-bob', 'litellm'] as const;
export type AiGatewayKind = (typeof AI_GATEWAY_KINDS)[number];

export function parseAiGatewayKind(value: unknown): AiGatewayKind | null {
  return AI_GATEWAY_KINDS.find((kind) => kind === value) ?? null;
}

export interface AiGatewayPreset {
  readonly id: AiGatewayPresetId;
  readonly name: string;
  readonly shortName?: string;
  readonly baseUrl: string | null;
  readonly kind?: AiGatewayKind;
  readonly urlPlaceholder?: string;
  readonly urlHint?: string;
  readonly keyUrl: string;
  readonly hosts: readonly string[];
  readonly path: string;
  readonly discoveryFormat: 'openai' | 'any' | 'ibm-bob';
  readonly inferenceAdapter?: 'ibm-bob';
  readonly keyHint?: string;
  readonly suggestedModelIds: readonly string[];
}

export const AI_GATEWAY_PRESETS: readonly AiGatewayPreset[] = [
  {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api',
    keyUrl: 'https://openrouter.ai/settings/keys',
    hosts: ['openrouter.ai'],
    path: '/api',
    discoveryFormat: 'openai',
    suggestedModelIds: [
      'anthropic/claude-opus-5.6',
      'anthropic/claude-sonnet-5.6',
      'anthropic/claude-haiku-5.5',
      'openai/gpt-6.1-sol',
      'openai/gpt-6.1-terra',
      'openai/gpt-6-luna',
    ],
  },
  {
    id: 'vercel',
    name: 'Vercel AI Gateway',
    shortName: 'Vercel',
    baseUrl: 'https://ai-gateway.vercel.sh',
    keyUrl: 'https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai%2Fapi-keys',
    hosts: ['ai-gateway.vercel.sh'],
    path: '',
    discoveryFormat: 'any',
    suggestedModelIds: [
      'anthropic/claude-opus-5.6',
      'anthropic/claude-sonnet-5.6',
      'anthropic/claude-haiku-5.5',
      'openai/gpt-6.1-sol',
      'openai/gpt-6.1-terra',
      'openai/gpt-6-luna',
    ],
  },
  {
    id: 'requesty',
    name: 'Requesty',
    baseUrl: 'https://router.requesty.ai',
    keyUrl: 'https://app.requesty.ai/api-keys',
    hosts: [
      'router.requesty.ai',
      'router.eu.requesty.ai',
      'router.us.requesty.ai',
      'router.ap.requesty.ai',
    ],
    path: '',
    discoveryFormat: 'any',
    suggestedModelIds: [
      'anthropic/claude-opus-5-6',
      'anthropic/claude-sonnet-5-6',
      'anthropic/claude-haiku-5-5',
      'openai/gpt-6.1-sol',
      'openai/gpt-6.1-terra',
      'openai/gpt-6-luna',
    ],
  },
  {
    id: 'ibm-bob',
    name: 'IBM Bob',
    baseUrl: 'https://api.us-east.bob.ibm.com/inference',
    kind: 'ibm-bob',
    urlHint: 'Change it for a self-hosted or custom Bob endpoint.',
    keyUrl: 'https://bob.ibm.com/docs/ide/account/api-keys',
    hosts: ['api.us-east.bob.ibm.com'],
    path: '/inference',
    discoveryFormat: 'ibm-bob',
    inferenceAdapter: 'ibm-bob',
    keyHint: 'Create an Inference API key. It needs no team or instance ID.',
    suggestedModelIds: ['fast'],
  },
  {
    id: 'litellm',
    name: 'LiteLLM',
    baseUrl: null,
    kind: 'litellm',
    urlPlaceholder: 'https://litellm.example.com',
    keyUrl: 'https://docs.litellm.ai/docs/proxy/virtual_keys',
    hosts: [],
    path: '',
    discoveryFormat: 'any',
    suggestedModelIds: [],
  },
];

const previousDottedSuggestions = [
  'anthropic/claude-opus-5.5',
  'anthropic/claude-sonnet-5.5',
];
const previousSuggestions: Partial<
  Record<AiGatewayPresetId, readonly string[]>
> = {
  openrouter: previousDottedSuggestions,
  vercel: previousDottedSuggestions,
  requesty: ['anthropic/claude-opus-5-5', 'anthropic/claude-sonnet-5-5'],
};

export function orderGatewayModelsForDefault<
  T extends { readonly gatewayId: string },
>(
  baseUrl: string | null | undefined,
  kind: AiGatewayKind | null | undefined,
  models: readonly T[],
): T[] {
  const preset = resolveAiGatewayPreset(baseUrl, kind);
  if (!preset) return [...models];
  const suggested = new Set([
    ...preset.suggestedModelIds,
    ...(previousSuggestions[preset.id] ?? []),
  ]);
  return [
    ...models.filter((model) => !suggested.has(model.gatewayId)),
    ...models.filter((model) => suggested.has(model.gatewayId)),
  ];
}

export function gatewayInferenceAdapter(
  baseUrl: string | null | undefined,
  kind: AiGatewayKind | null | undefined,
): 'ibm-bob' | undefined {
  return resolveAiGatewayPreset(baseUrl, kind)?.inferenceAdapter;
}

export function resolveAiGatewayPreset(
  baseUrl: string | null | undefined,
  kind: AiGatewayKind | null | undefined,
): AiGatewayPreset | null {
  if (kind)
    return AI_GATEWAY_PRESETS.find((preset) => preset.kind === kind) ?? null;
  return matchAiGatewayPreset(baseUrl);
}

export function isCustomPresetUrl(
  preset: AiGatewayPreset | null,
  baseUrl: string | null | undefined,
): boolean {
  if (!preset?.kind || !preset.baseUrl) return false;
  return (
    normalizeModelGatewayBaseUrl(baseUrl) !==
    normalizeModelGatewayBaseUrl(preset.baseUrl)
  );
}

export function matchAiGatewayPreset(
  baseUrl: string | null | undefined,
): AiGatewayPreset | null {
  const normalized = normalizeModelGatewayBaseUrl(baseUrl);
  if (normalized === null) return null;
  const url = new URL(normalized);
  const path = url.pathname.replace(/\/+$/, '');
  return (
    AI_GATEWAY_PRESETS.find(
      (preset) => preset.hosts.includes(url.hostname) && preset.path === path,
    ) ?? null
  );
}

export function nextAiGatewayKind(
  patch: {
    readonly baseUrl?: string | null;
    readonly kind?: AiGatewayKind | null;
  },
  currentBaseUrl: string | null,
  currentKind: AiGatewayKind | null,
  nextBaseUrl: string | null,
): AiGatewayKind | null {
  if (nextBaseUrl === null) return null;
  if (patch.kind !== undefined) return patch.kind;
  if (
    patch.baseUrl !== undefined &&
    normalizeModelGatewayBaseUrl(patch.baseUrl) !==
      normalizeModelGatewayBaseUrl(currentBaseUrl)
  )
    return null;
  return currentKind;
}
