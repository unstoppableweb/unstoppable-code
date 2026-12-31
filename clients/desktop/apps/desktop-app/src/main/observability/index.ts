import { createDesktopObservabilityHost } from './host';
import { ObservabilityService } from './service';

let service: ObservabilityService | null = null;

export function getObservabilityService(): ObservabilityService {
  if (!service) {
    service = new ObservabilityService(createDesktopObservabilityHost());
  }
  return service;
}

export function peekObservabilityService(): ObservabilityService | null {
  return service;
}

export async function initializeObservabilityService(): Promise<ObservabilityService> {
  const instance = getObservabilityService();
  await instance.start();
  return instance;
}
