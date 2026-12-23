import { normalizeModelGatewayBaseUrl } from '../canopy-server';

export type AiGatewayPresetId =
  | 'openrouter'
  | 'vercel'
  | 'requesty'
  | 'ibm-bob'
  | 'litellm';

/**
 * The presets a saved gateway can name explicitly, because their URL is
 * editable or user-supplied and so can't be recognized from the URL alone.
 * A client that doesn't know a kind reads it as none, so the URL decides.
 */
export const AI_GATEWAY_KINDS = ['ibm-bob', 'litellm'] as const;
export type AiGatewayKind = (typeof AI_GATEWAY_KINDS)[number];

/** Narrow an untrusted stored or wire value to a known kind. */
export function parseAiGatewayKind(value: unknown): AiGatewayKind | null {
  return AI_GATEWAY_KINDS.find((kind) => kind === value) ?? null;
}

/**
 * A well-known gateway offered as a one-click setup tile. A saved gateway is
 * recognized from its base URL, except a preset with an editable URL, whose
 * saved gateway records its `kind`.
 */
export interface AiGatewayPreset {
  readonly id: AiGatewayPresetId;
  readonly name: string;
  /** Shorter brand used in "Get a key from …" and failure copy; defaults to `name`. */
  readonly shortName?: string;
  /** Null when the user supplies the URL (self-hosted). */
  readonly baseUrl: string | null;
  /**
   * Set when setup shows `baseUrl` prefilled but editable, for a self-hosted
   * or custom deployment, or when the user supplies the URL. The saved
   * gateway then records this kind, so it keeps the preset's name, discovery
   * and adapter at any URL.
   */
  readonly kind?: AiGatewayKind;
  readonly urlPlaceholder?: string;
  /** Help under an editable prefilled URL, saying when to change it. */
  readonly urlHint?: string;
  readonly keyUrl: string;
  /** Hostnames recognized as this gateway, including regional hosts. */
  readonly hosts: readonly string[];
  /** Normalized path that must match exactly: '/api' or ''. */
  readonly path: string;
  /**
   * 'openai' gateways answer `anthropic-version` with a truncated Anthropic
   * page. 'ibm-bob' lists models at `/v1/model/info` and takes its key only as
   * `x-api-key`.
   */
  readonly discoveryFormat: 'openai' | 'any' | 'ibm-bob';
  /**
   * Set when the gateway answers neither the Anthropic Messages nor the
   * Responses API: every request goes through this adapter instead.
   */
  readonly inferenceAdapter?: 'ibm-bob';
  /** Which kind of key to create, shown beside the key link. */
  readonly keyHint?: string;
  /** Exact gateway IDs preselected on first setup, intersected with discovery. */
  readonly suggestedModelIds: readonly string[];
}

// Opus and Sonnet IDs were verified live on 2026-12-21, the others on
// 2026-11-10. Luna has no 6.1 release yet. Refresh them when model
// generations change; a retired ID silently drops out of the intersection.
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
    // IBM's US East inference endpoint. Bob's Inference API keys answer Chat
    // Completions only (live-qualified 2026-12-03 with `fast`); the Messages
    // and Responses paths refused a valid Inference key, so every request
    // goes through the IBM Bob adapter.
    id: 'ibm-bob',
    name: 'IBM Bob',
    baseUrl: 'https://api.us-east.bob.ibm.com/inference',
    // Bob also runs self-hosted and at custom endpoints.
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
    // Self-hosted at any URL, so only the kind can keep its name and icon.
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

/**
 * Order a saved gateway's models for picking a default, models the user
 * chose first.
 *
 * Nothing records whether a saved model was one of the preset's suggestions or
 * one the user turned on themselves, so this infers it: a model outside the
 * matching preset's current and former suggestions was chosen deliberately, and
 * leads. Both groups keep their saved order. A gateway with no preset keeps its
 * saved order. Models the user turned off are absent from the saved list, so
 * they never appear here.
 *
 * Keep retired suggestions in `previousSuggestions` for saved gateways only.
 *
 * Shared by the desktop resolver and the web cloud catalog so both hosts pick
 * the same default for the same gateway.
 */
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

/** The inference adapter a saved gateway needs, if any. */
export function gatewayInferenceAdapter(
  baseUrl: string | null | undefined,
  kind: AiGatewayKind | null | undefined,
): 'ibm-bob' | undefined {
  return resolveAiGatewayPreset(baseUrl, kind)?.inferenceAdapter;
}

/**
 * The preset a saved gateway belongs to: the one its stored `kind` names,
 * else the one its URL matches. Use this, not `matchAiGatewayPreset`, for
 * anything about a saved gateway, so a custom Bob URL stays Bob.
 */
export function resolveAiGatewayPreset(
  baseUrl: string | null | undefined,
  kind: AiGatewayKind | null | undefined,
): AiGatewayPreset | null {
  if (kind)
    return AI_GATEWAY_PRESETS.find((preset) => preset.kind === kind) ?? null;
  return matchAiGatewayPreset(baseUrl);
}

/**
 * Whether a gateway sits away from the default URL of a preset whose URL is
 * editable (one with a `kind`). Such a URL can't identify the preset, so it
 * is worth showing beside the preset's name and the saved gateway needs the
 * kind. A hosted preset's regional hosts are recognized from the URL and
 * never count.
 */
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

/**
 * Recognize a hosted preset from a base URL. Never throws and never rewrites
 * the URL; self-hosted presets have no hosts, so they never match.
 */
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

/**
 * The kind a gateway save stores. A patch that names one wins; otherwise a
 * new URL from a caller that doesn't know about kinds clears it, so the URL
 * decides again. No URL, no kind.
 */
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
