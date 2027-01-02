export function resolveAnthropicMockEnvOverride():
  | Record<string, string>
  | undefined {
  if (typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__) {
    const baseUrl = process.env.CANOPY_MOCK_LLM_BASE_URL?.trim();
    if (baseUrl) {
      const apiKey = process.env.CANOPY_MOCK_API_KEY ?? 'mock';
      return {
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_AUTH_TOKEN: apiKey,
        ANTHROPIC_API_KEY: apiKey,
      };
    }
  }
  return undefined;
}

export interface CodexMockAppServerOverride {
  env: Record<string, string>;
  configArgs: string[];
}

export function resolveCodexMockAppServerOverride(
  nativeOpenAI = false,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): CodexMockAppServerOverride | undefined {
  if (typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__) {
    const effectiveEnvironment = { ...process.env, ...environment };
    if (effectiveEnvironment.CANOPY_E2E_CODEX_REAL_ROUTING === '1')
      return undefined;
    const rawBaseUrl = effectiveEnvironment.CANOPY_MOCK_LLM_BASE_URL?.trim();
    if (rawBaseUrl) {
      const baseUrl = `${rawBaseUrl.replace(/\/+$/, '')}/v1`;
      if (nativeOpenAI) {
        return {
          env: {
            OPENAI_BASE_URL: baseUrl,
            OPENAI_API_KEY: effectiveEnvironment.CANOPY_MOCK_API_KEY ?? 'mock',
          },
          configArgs: ['-c', `openai_base_url=${JSON.stringify(baseUrl)}`],
        };
      }
      const providerId = 'canopy-mock';
      const overrides: Record<string, string> = {
        [`model_providers.${providerId}.name`]: 'Canopy Mock',
        [`model_providers.${providerId}.base_url`]: baseUrl,
        [`model_providers.${providerId}.wire_api`]: 'responses',
        [`model_providers.${providerId}.requires_openai_auth`]: 'false',
        [`model_providers.${providerId}.env_key`]: 'CANOPY_MOCK_API_KEY',
        model_provider: providerId,
      };
      return {
        env: {
          CANOPY_MOCK_API_KEY:
            effectiveEnvironment.CANOPY_MOCK_API_KEY ?? 'mock',
        },
        configArgs: Object.entries(overrides).flatMap(([key, value]) => [
          '-c',
          `${key}=${value}`,
        ]),
      };
    }
  }
  return undefined;
}

export function resolvePipelineMockEnvOverride(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> | undefined {
  if (typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__) {
    const baseUrl = environment.CANOPY_MOCK_LLM_BASE_URL?.trim();
    if (baseUrl) {
      const apiKey = environment.CANOPY_MOCK_API_KEY ?? 'mock';
      return {
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_AUTH_TOKEN: apiKey,
        ANTHROPIC_API_KEY: apiKey,
        CANOPY_MOCK_LLM_BASE_URL: baseUrl,
        CANOPY_MOCK_API_KEY: apiKey,
        ...(environment.CANOPY_E2E_CODEX_REAL_ROUTING === '1' && {
          CANOPY_E2E_CODEX_REAL_ROUTING: '1',
        }),
      };
    }
  }
  return undefined;
}
