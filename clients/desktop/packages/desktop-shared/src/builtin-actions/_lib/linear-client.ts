import { LinearClient } from '@linear/sdk';

export function createLinearClient(apiKey: string): unknown {
  const clientConstructor: unknown = LinearClient;
  if (typeof clientConstructor !== 'function') {
    throw new Error('Linear client is unavailable');
  }

  const apiUrl =
    typeof __CANOPY_E2E__ !== 'undefined' &&
    __CANOPY_E2E__ &&
    typeof __CANOPY_LINEAR_API_BASE_URL__ === 'string'
      ? __CANOPY_LINEAR_API_BASE_URL__.trim()
      : undefined;
  const options: { apiKey: string; apiUrl?: string } =
    apiUrl && apiUrl.length > 0 ? { apiKey, apiUrl } : { apiKey };

  return Reflect.construct(clientConstructor, [options]);
}
