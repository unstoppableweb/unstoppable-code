import type { AiGatewayConnectionResult } from '@canopy/protocol/model-gateway/discovery';
import type { AiGatewayPreset } from '@canopy/protocol/model-gateway/presets';
import { MODEL_GATEWAY_CUSTODY_ERROR_CODES } from '@canopy/protocol/canopy-core';
import type { KnownSettingsError } from '../errors';

export const AI_GATEWAY_ERROR_SCOPE = 'settings.ai-gateway';

export const AI_GATEWAY_STALE_COPY =
  'This gateway changed since you opened it. Reload the page and try again.';

export const AI_GATEWAY_KEYS_UNAVAILABLE_COPY =
  "Your AI gateway keys aren't available right now. Restart the app on your computer, then try again.";
export const AI_GATEWAY_KEYS_REPAIR_COPY =
  "Couldn't load your AI gateway keys. Unlock secure storage on your computer if asked, then try again.";

export const AI_GATEWAY_KNOWN_ERRORS: readonly KnownSettingsError[] = [
  { status: 409, copy: AI_GATEWAY_STALE_COPY },
  {
    serverCode: 'background_service_unavailable',
    copy: AI_GATEWAY_KEYS_UNAVAILABLE_COPY,
  },
  {
    serverCode: MODEL_GATEWAY_CUSTODY_ERROR_CODES.notSeeded,
    copy: AI_GATEWAY_KEYS_REPAIR_COPY,
  },
];

export function connectionFailureCopy(
  status: Exclude<AiGatewayConnectionResult['status'], 'connected'>,
  keepsKeys: boolean,
  providerName?: string,
  inferenceAdapter?: AiGatewayPreset['inferenceAdapter'],
): string {
  if (status === 'unreachable' && inferenceAdapter === 'ibm-bob')
    return "Couldn't connect to IBM Bob. Its network may have refused the request before checking your key. Check your connection and try again.";
  switch (status) {
    case 'unauthorized':
      return providerName
        ? `${providerName} didn't accept that API key.`
        : "Your gateway didn't accept that API key.";
    case 'unreachable':
      if (providerName)
        return `Couldn't reach ${providerName}. Check your connection.`;
      return keepsKeys
        ? "Couldn't reach your gateway. Check the URL and your connection."
        : "Couldn't reach your gateway. It needs a public HTTPS URL.";
    case 'invalid_url':
      return 'Enter a valid HTTPS gateway URL.';
    case 'key_required':
      return 'Enter your API key.';
  }
}

export function presetShortName(
  preset: AiGatewayPreset | null,
): string | undefined {
  return preset && preset.baseUrl !== null
    ? (preset.shortName ?? preset.name)
    : undefined;
}

export function maskedKeySuffix(key: string): string | null {
  const trimmed = key.trim();
  if (trimmed.length < 8) return null;
  const prefix = /^[a-z]{2,4}-/i.exec(trimmed)?.[0] ?? '';
  return `${prefix}…${trimmed.slice(-4)}`;
}
