import { EXTERNAL_AGENTS_PATH } from '@canopy/ui-app/external-agents/paths';

export function externalAgentsUrl(origin: string): string {
  return new URL(EXTERNAL_AGENTS_PATH, origin).href;
}
