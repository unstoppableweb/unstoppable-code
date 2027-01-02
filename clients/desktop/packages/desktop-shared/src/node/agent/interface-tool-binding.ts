import type { InterfaceToolRegistry } from '@canopy/core-runtime/node/client';
import type { InterfaceToolName } from '@canopy/protocol/canopy-core';
import type { AssistantMode } from '@canopy/desktop-shared/types';

let sessionRegistry: InterfaceToolRegistry | null = null;
let audienceResolver: ((chatId: string) => string | null) | null = null;

const APP_ADVISOR_INTERFACE_TOOLS: ReadonlySet<InterfaceToolName> = new Set([
  'ui.app_advisor.present',
  'ui.app_advisor.show_files',
  'ui.get_current_ui_state',
  'ui.show_files',
]);

export function setSessionInterfaceToolRegistry(
  registry: InterfaceToolRegistry | null,
): void {
  sessionRegistry = registry;
}

export function getSessionInterfaceToolRegistry(): InterfaceToolRegistry | null {
  return sessionRegistry;
}

export function setInterfaceToolAudienceResolver(
  resolver: ((chatId: string) => string | null) | null,
): void {
  audienceResolver = resolver;
}

export function interfaceToolAudience(
  chatId: string | undefined,
): string | undefined {
  if (chatId === undefined) return undefined;
  return audienceResolver?.(chatId) ?? undefined;
}

export function interfaceToolAudienceOf(chatId: string | undefined): {
  audience?: string;
} {
  const audience = interfaceToolAudience(chatId);
  return audience === undefined ? {} : { audience };
}

export function localMainWindowServes(chatId: string | undefined): boolean {
  if (interfaceToolAudience(chatId) !== undefined) return false;
  return (
    sessionRegistry?.available().toolNames.includes('ui.app_advisor.present') ??
    false
  );
}

export function resolveSessionInterfaceTools(opts: {
  assistantMode?: AssistantMode;
  chatId?: string;
}): readonly InterfaceToolName[] {
  const live =
    sessionRegistry?.availableFor(interfaceToolAudience(opts.chatId)) ?? [];
  switch (opts.assistantMode) {
    case 'app-advisor':
      return live
        .filter((name) => APP_ADVISOR_INTERFACE_TOOLS.has(name))
        .sort();
    case 'pipeline-editor':
      return live.filter((name) => name.startsWith('ui.pipeline_editor.'));
    default:
      return live.filter((name) => name === 'ui.show_files');
  }
}

export function interfaceToolsSignature(
  tools: readonly InterfaceToolName[] | undefined,
): string {
  return [...(tools ?? [])].sort().join(',');
}

export function hasInterfaceTool(
  tools: readonly InterfaceToolName[] | undefined,
  name: InterfaceToolName,
): boolean {
  return tools?.includes(name) ?? false;
}
