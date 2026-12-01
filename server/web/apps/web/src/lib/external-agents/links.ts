import { EXTERNAL_AGENTS_PATH } from '@canopy/ui-app/external-agents/paths';

/** The absolute External agents page, where a person connects computers. */
export function externalAgentsUrl(origin: string): string {
  return new URL(EXTERNAL_AGENTS_PATH, origin).href;
}
