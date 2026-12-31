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

export type ProviderKeyProbeResult =
  | {
      readonly status: 'valid';
      readonly modelIds: readonly string[];
      readonly modelsListed: boolean;
    }
  | { readonly status: 'rejected' }
  | { readonly status: 'unreachable' };

export const PROVIDER_KEY_PROBE_TIMEOUT_MS = 10_000;
const ANTHROPIC_PAGE_LIMIT = 1000;
const ANTHROPIC_MAX_PAGES = 5;
export const ANTHROPIC_API_VERSION = '2023-06-01';

export const PROVIDER_KEY_PROVIDER_NAMES: Readonly<
  Record<ProviderKeyProvider, string>
> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
};

export const PROVIDER_KEY_KEY_NAMES: Readonly<
  Record<ProviderKeyProvider, string>
> = {
  anthropic: 'Claude API key',
  openai: 'ChatGPT API key',
};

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
    if (response.status === 401 || response.status === 403)
      return page === 0 ? { status: 'rejected' } : unlisted();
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
  return unlisted();
}

async function probeOpenAi(apiKey: string): Promise<ProviderKeyProbeResult> {
  const response = await get(
    `${PROVIDER_KEY_UPSTREAM.origins.openai}/v1/models`,
    { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
  );
  if (response.status === 401) return { status: 'rejected' };
  if (response.status === 403 || response.status === 429) return unlisted();
  if (response.status !== 200) return { status: 'unreachable' };
  const result = await parsedIds(response);
  return result.parsed
    ? { status: 'valid', modelIds: result.ids, modelsListed: true }
    : unlisted();
}

export async function probeProviderKey(
  provider: ProviderKeyProvider,
  apiKey: string,
): Promise<ProviderKeyProbeResult> {
  try {
    return provider === 'anthropic'
      ? await probeAnthropic(apiKey)
      : await probeOpenAi(apiKey);
  } catch {
    return { status: 'unreachable' };
  }
}
