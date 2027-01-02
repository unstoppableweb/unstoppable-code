import type { DetectedMcpServerInfo } from '@canopy/execution-engine/types/mcp-servers';
import type { WorkspaceTemplateStarterPrompt } from '@canopy/protocol/workspace-templates';
import {
  GENERIC_FALLBACK_PROMPTS,
  MCP_PROMPT_INDEX,
  synthesizedPromptForServer,
  type GenericPromptSurface,
  type SuggestedPrompt,
} from './mcpPromptIndex';

export const MAX_SUGGESTED_PROMPTS = 3;

const ELIGIBLE_AUTH_STATUSES: ReadonlySet<DetectedMcpServerInfo['authStatus']> =
  new Set<DetectedMcpServerInfo['authStatus']>([
    'connected',
    'not_configured',
    'unsupported',
  ]);

export interface EligibleCuratedServer {
  key: string;
  displayName: string;
}

export function eligibleCuratedServers(
  servers: readonly DetectedMcpServerInfo[],
): EligibleCuratedServer[] {
  const eligible: EligibleCuratedServer[] = [];
  for (const server of servers) {
    if (
      server.curatedKey !== undefined &&
      server.enabled &&
      ELIGIBLE_AUTH_STATUSES.has(server.authStatus) &&
      !eligible.some((entry) => entry.key === server.curatedKey)
    ) {
      eligible.push({
        key: server.curatedKey,
        displayName: server.displayName,
      });
    }
  }
  return eligible;
}

export function suggestionPoolSignature(
  eligibleKeys: readonly string[],
): string {
  return [...eligibleKeys].sort().join('|');
}

export function starterPromptsAsSuggestions(
  starterPrompts: readonly WorkspaceTemplateStarterPrompt[],
): SuggestedPrompt[] {
  return starterPrompts.map((prompt) => ({
    id: prompt.id,
    curatedKey: null,
    text: prompt.text,
    userAuthored: true,
  }));
}

function topUpPool(
  surface: GenericPromptSurface,
  starterPrompts: readonly WorkspaceTemplateStarterPrompt[] | null | undefined,
  seedingBlueprintStarterPrompts:
    | readonly WorkspaceTemplateStarterPrompt[]
    | null
    | undefined,
): readonly SuggestedPrompt[] {
  if (starterPrompts !== undefined && starterPrompts !== null) {
    return starterPromptsAsSuggestions(starterPrompts);
  }
  if (
    seedingBlueprintStarterPrompts !== undefined &&
    seedingBlueprintStarterPrompts !== null
  ) {
    return starterPromptsAsSuggestions(seedingBlueprintStarterPrompts);
  }
  return GENERIC_FALLBACK_PROMPTS[surface];
}

export function minimumSuggestedPromptCount(
  surface: GenericPromptSurface,
  starterPrompts?: readonly WorkspaceTemplateStarterPrompt[] | null,
  seedingBlueprintStarterPrompts?:
    | readonly WorkspaceTemplateStarterPrompt[]
    | null,
): number {
  return Math.min(
    MAX_SUGGESTED_PROMPTS,
    topUpPool(surface, starterPrompts, seedingBlueprintStarterPrompts).length,
  );
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export function pickSuggestedPrompts(
  eligible: readonly EligibleCuratedServer[],
  random: () => number,
  surface: GenericPromptSurface,
  starterPrompts?: readonly WorkspaceTemplateStarterPrompt[] | null,
  seedingBlueprintStarterPrompts?:
    | readonly WorkspaceTemplateStarterPrompt[]
    | null,
): SuggestedPrompt[] {
  const pools = shuffled(eligible, random).map(({ key, displayName }) =>
    Object.prototype.hasOwnProperty.call(MCP_PROMPT_INDEX, key) &&
    MCP_PROMPT_INDEX[key].length > 0
      ? shuffled(MCP_PROMPT_INDEX[key], random)
      : [synthesizedPromptForServer(key, displayName)],
  );

  const picked: SuggestedPrompt[] = [];
  let round = 0;
  while (picked.length < MAX_SUGGESTED_PROMPTS) {
    let tookAny = false;
    for (const pool of pools) {
      if (picked.length >= MAX_SUGGESTED_PROMPTS) break;
      const prompt = pool[round];
      if (prompt !== undefined) {
        picked.push(prompt);
        tookAny = true;
      }
    }
    if (!tookAny) break;
    round += 1;
  }

  const topUp = topUpPool(
    surface,
    starterPrompts,
    seedingBlueprintStarterPrompts,
  );
  for (const prompt of shuffled(topUp, random)) {
    if (picked.length >= MAX_SUGGESTED_PROMPTS) break;
    picked.push(prompt);
  }
  return picked;
}
