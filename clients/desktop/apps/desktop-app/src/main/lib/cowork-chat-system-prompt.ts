import {
  DEFERRED_TOOLS_OCCASIONS,
  DEFERRED_TOOLS_SERVICE_GUIDANCE,
} from '@canopy/execution-engine/lib/deferred-tool-definitions';
import { getProviderToolName } from '@canopy/execution-engine/lib/canopy-injected-tools';
import { buildCoworkFolderPrompt } from '@canopy/execution-engine/lib/canopy-tool-prompt/cowork-session';
import { buildLocalMemoryPromptNudge } from '@canopy/execution-engine/lib/canopy-tool-prompt/worktree-session';
import { buildCoworkInjectedToolPrompt } from '../canopy-tools/prompting';

export { buildLocalMemoryPromptNudge };

export function buildCoworkSystemPromptAppend(
  localMemoryEnabled: boolean,
  options: {
    harness?:
      | 'claude'
      | 'codex'
      | 'cursor'
      | 'copilot'
      | 'antigravity'
      | 'opencode';
  } = {},
  privateMemory = false,
): string {
  const coworkPrompt = buildCoworkFolderPrompt();
  if (
    options.harness === 'cursor' ||
    options.harness === 'copilot' ||
    options.harness === 'antigravity' ||
    options.harness === 'opencode'
  )
    return coworkPrompt;
  const claudeSearchDeferredToolsToolName = getProviderToolName(
    'search_deferred_tools',
    'claude',
  );
  const codexSearchDeferredToolsToolName = getProviderToolName(
    'search_deferred_tools',
    'codex',
  );
  const claudeLoadDeferredToolsToolName = getProviderToolName(
    'load_deferred_tools',
    'claude',
  );
  const codexLoadDeferredToolsToolName = getProviderToolName(
    'load_deferred_tools',
    'codex',
  );
  const deferredToolsPrompt = `Deferred tools: use SearchDeferredTools (Claude: ${claudeSearchDeferredToolsToolName}; Codex: ${codexSearchDeferredToolsToolName}) and LoadDeferredTools (Claude: ${claudeLoadDeferredToolsToolName}; Codex: ${codexLoadDeferredToolsToolName}) to discover and enable missing skills, plugins and MCP servers, but ONLY when ${DEFERRED_TOOLS_OCCASIONS}. ${DEFERRED_TOOLS_SERVICE_GUIDANCE} These tools are only for already-installed local resources absent from the agent's current Skills list and callable tool surface. Check the capabilities already available in this chat first; never search for or load a skill, plugin, MCP server, or command that is already available—use it directly. Search first, then load only refs returned by search. Batch multiple queries or items in one call. A skill search also searches plugin-owned skills and slash commands, returning the parent plugin ref with matchedMembers; use plugin:skill syntax to scope the member search to a plugin. Do not use them proactively, for adjacent capabilities, recommendations, marketplace lookup, installation, or OAuth setup. If LoadDeferredTools enables at least one item, this turn will stop and resume automatically after the requested items are available.`;
  const localMemoryPrompt = buildLocalMemoryPromptNudge(
    localMemoryEnabled,
    privateMemory,
  );
  return [coworkPrompt, deferredToolsPrompt, localMemoryPrompt]
    .filter((part): part is string => part !== undefined)
    .join('\n\n');
}

export function buildCoworkDispatchSystemPromptAppend(
  harness:
    | 'claude'
    | 'codex'
    | 'cursor'
    | 'copilot'
    | 'antigravity'
    | 'opencode',
  localMemoryEnabled: boolean,
  privateMemory: boolean,
  includeChatVisuals: boolean,
): string {
  if (
    harness === 'cursor' ||
    harness === 'copilot' ||
    harness === 'antigravity' ||
    harness === 'opencode'
  )
    return buildCoworkSystemPromptAppend(
      localMemoryEnabled,
      {
        harness,
      },
      privateMemory,
    );
  return `${buildCoworkSystemPromptAppend(localMemoryEnabled, {}, privateMemory)}\n\n${buildCoworkInjectedToolPrompt(harness, includeChatVisuals)}`;
}
