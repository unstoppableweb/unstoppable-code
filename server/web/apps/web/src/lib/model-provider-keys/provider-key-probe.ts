import 'server-only';
import type { ProviderKeyProvider } from '@canopy/protocol/canopy-core';
import {
  MODEL_GATEWAY_DISCOVERY_MAX_BYTES,
  parseGatewayModelList,
} from '@canopy/protocol/model-gateway/discovery';
import {
  fetchPublicHttpsResponse,
  type PublicHttpsFetchDependencies,
} from '@/lib/plugin-marketplaces/public-https-fetch';

/**
 * Checks a person's own Anthropic or OpenAI key against the provider's model
 * list before it is stored. The key is transient here: it is never logged,
 * placed in an error, or returned.
 */
export type ProviderKeyProbeResult =
  | {
      readonly status: 'valid';
      /** Listed provider model ids; empty when `modelsListed` is false. */
      readonly modelIds: readonly string[];
      readonly modelsListed: boolean;
    }
  | { readonly status: 'rejected' }
  | { readonly status: 'unreachable' };

/** The same timeout as the AI gateway probe. */
export const PROVIDER_KEY_PROBE_TIMEOUT_MS = 10_000;
/** Anthropic's largest page; pages beyond the bound save `modelsListed: false`. */
const ANTHROPIC_PAGE_LIMIT = 1000;
const ANTHROPIC_MAX_PAGES = 5;
export const ANTHROPIC_API_VERSION = '2023-06-01';

/** Each provider's display name, for messages that name it. */
export const PROVIDER_KEY_PROVIDER_NAMES: Readonly<
  Record<ProviderKeyProvider, string>
> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
};

/**
 * Each key's name as Model providers settings shows it ("Claude API key"),
 * for messages about the saved key itself. Messages about the provider's
 * account or service keep {@link PROVIDER_KEY_PROVIDER_NAMES}.
 */
export const PROVIDER_KEY_KEY_NAMES: Readonly<
  Record<ProviderKeyProvider, string>
> = {
  anthropic: 'Claude API key',
  openai: 'ChatGPT API key',
};

/**
 * Provider origins for both the save probe and the `byok/` proxy route, so a
 * key is only ever sent to these hosts. Fixed in production; tests replace
 * them.
 */
export const PROVIDER_KEY_UPSTREAM: {
  origins: Record<ProviderKeyProvider, string>;
  dependencies: PublicHttpsFetchDependencies | undefined;
} = {
  origins: {
    anthropic: 'https://api.anthropic.com',
    openai: 'https://api.openai.com',
  },
  dependencies: undefined,
};

async function get(
  url: string,
  headers: Record<string, string>,
): Promise<Response> {
  return fetchPublicHttpsResponse(
    url,
    { method: 'GET', headers },
    {
      timeoutMs: PROVIDER_KEY_PROBE_TIMEOUT_MS,
      maxBytes: MODEL_GATEWAY_DISCOVERY_MAX_BYTES,
      ...(PROVIDER_KEY_UPSTREAM.dependencies
        ? { dependencies: PROVIDER_KEY_UPSTREAM.dependencies }
        : {}),
    },
  );
}

async function parsedIds(response: Response): Promise<{
  readonly ids: readonly string[];
  readonly parsed: boolean;
  readonly body: unknown;
}> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ids: [], parsed: false, body: null };
  }
  const isList =
    typeof body === 'object' &&
    body !== null &&
    'data' in body &&
    Array.isArray(body.data);
  if (!isList) return { ids: [], parsed: false, body };
  return {
    ids: parseGatewayModelList(body).map((model) => model.id),
    parsed: true,
    body,
  };
}

const unlisted = (): ProviderKeyProbeResult => ({
  status: 'valid',
  modelIds: [],
  modelsListed: false,
});

function anthropicNextCursor(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const hasMore = 'has_more' in body && body.has_more === true;
  const lastId = 'last_id' in body ? body.last_id : null;
  return hasMore && typeof lastId === 'string' && lastId.length > 0
    ? lastId
    : null;
}

async function probeAnthropic(apiKey: string): Promise<ProviderKeyProbeResult> {
  const headers = {
    'x-api-key': apiKey,
    'anthropic-version': ANTHROPIC_API_VERSION,
    accept: 'application/json',
  };
  const ids: string[] = [];
  let afterId: string | null = null;
  for (let page = 0; page < ANTHROPIC_MAX_PAGES; page += 1) {
    const query = new URLSearchParams({ limit: String(ANTHROPIC_PAGE_LIMIT) });
    if (afterId !== null) query.set('after_id', afterId);
    const response = await get(
      `${PROVIDER_KEY_UPSTREAM.origins.anthropic}/v1/models?${query.toString()}`,
      headers,
    );
    // Every usable Anthropic key may list models, so a 403 here refuses the
    // key itself. On a turn, a 403 refuses only that request (the proxy's
    // `provider_refused`) and leaves the key saved.
    if (response.status === 401 || response.status === 403)
      return page === 0 ? { status: 'rejected' } : unlisted();
    // A rate limit means the provider knew the key: save it, without its
    // model list. Anything else before a page loaded checked nothing, so the
    // person retries; after one, only the list is incomplete.
    if (response.status === 429) return unlisted();
    if (response.status !== 200)
      return page === 0 ? { status: 'unreachable' } : unlisted();
    const result = await parsedIds(response);
    if (!result.parsed) return unlisted();
    ids.push(...result.ids);
    afterId = anthropicNextCursor(result.body);
    if (afterId === null)
      return {
        status: 'valid',
        modelIds: [...new Set(ids)],
        modelsListed: true,
      };
  }
  // More pages than the bound: the key works, but the list is incomplete.
  return unlisted();
}

async function probeOpenAi(apiKey: string): Promise<ProviderKeyProbeResult> {
  const response = await get(
    `${PROVIDER_KEY_UPSTREAM.origins.openai}/v1/models`,
    { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
  );
  if (response.status === 401) return { status: 'rejected' };
  // A restricted key without the models scope still works for chats, and a
  // rate limit (or exhausted quota) means OpenAI knew the key: save it,
  // without its model list.
  if (response.status === 403 || response.status === 429) return unlisted();
  if (response.status !== 200) return { status: 'unreachable' };
  const result = await parsedIds(response);
  return result.parsed
    ? { status: 'valid', modelIds: result.ids, modelsListed: true }
    : unlisted();
}

/**
 * | Result | Outcome |
 * | 200 parseable | valid, listed |
 * | 200 unparseable | valid, not listed |
 * | 401, Anthropic 403 | rejected |
 * | OpenAI 403, 429, Anthropic 5xx after a listed page | valid, not listed |
 * | 5xx before any page, timeout, network, redirect, other | unreachable |
 */
export async function probeProviderKey(
  provider: ProviderKeyProvider,
  apiKey: string,
): Promise<ProviderKeyProbeResult> {
  try {
    return provider === 'anthropic'
      ? await probeAnthropic(apiKey)
      : await probeOpenAi(apiKey);
  } catch {
    // Never surface the cause: a transport error could echo request headers.
    return { status: 'unreachable' };
  }
}
