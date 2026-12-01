import type { RemoteControlChatAgentProviderType } from '@canopy/protocol/remote-control/shell';
import type { ChatSettings } from '@canopy/protocol/portable-tasks';
import type { ResolvedRemote } from '../../remotes/types';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  CONNECTED_CHAT_SETTING_MESSAGES,
  connectedProviderType,
} from './chat-settings';
import { runConnectedHostModelList } from './remote-model-list';

/** Assert a provider hint before a model-owned worktree setting is applied. */
export async function connectedWorktreeModelProviderRefusal(
  settings: ChatSettings | undefined,
  input: { host: string; projectId: string },
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolError | null> {
  if (settings?.providerType === undefined) return null;
  // Reuse model_list's session-catalog preference and project-scoped fallback
  // agreement rules. This is a cached read, never a host command or refresh.
  const catalog = await runConnectedHostModelList(input, context, remote);
  // An unread catalog proves no mismatch; report why it could not be read.
  if (!catalog.ok) return catalog.error;
  const matches = catalog.output.items.filter(
    (model) => model.modelId === settings.model,
  );
  if (
    matches.length > 0 &&
    matches.every(
      (model) =>
        model.provider !== 'unknown' &&
        model.provider === settings.providerType,
    )
  ) {
    return null;
  }
  return toolError('capability_missing', CONNECTED_CHAT_SETTING_MESSAGES.S3);
}

export async function connectedRequestedModelPluginProvider(
  settings: ChatSettings | undefined,
  input: { host: string; projectId: string },
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  providerTypeAssertion?: string,
): Promise<
  | { ok: true; providerType: RemoteControlChatAgentProviderType }
  | { ok: false; error: ToolError }
> {
  const refusal = () =>
    toolError('capability_missing', CONNECTED_CHAT_SETTING_MESSAGES.S3);
  if (settings?.model === undefined) {
    return { ok: false, error: refusal() };
  }

  const catalog = await runConnectedHostModelList(input, context, remote);
  if (!catalog.ok) return { ok: false, error: catalog.error };
  const matches = catalog.output.items.filter(
    (model) => model.modelId === settings.model,
  );
  const providers = [...new Set(matches.map((model) => model.provider))];
  if (providers.length !== 1) return { ok: false, error: refusal() };

  const resolved = connectedProviderType(providers[0]);
  if (!resolved.ok || resolved.providerType === undefined) {
    return { ok: false, error: refusal() };
  }
  if (
    providerTypeAssertion !== undefined &&
    providerTypeAssertion !== resolved.providerType
  ) {
    return { ok: false, error: refusal() };
  }
  return { ok: true, providerType: resolved.providerType };
}
