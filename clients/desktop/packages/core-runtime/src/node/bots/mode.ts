import {
  lowerEffectiveBotMode,
  orgBotModePoliciesFromResponse,
  resolveBotMode,
  type EffectiveBotMode,
} from '@canopy/protocol/bots/bot-mode';
import type { RemoteBotMode } from '@canopy/protocol/remote-control/bot-mode-read';
import {
  isSameWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';

function organizationId(context: WorkspaceContext): string | null {
  return context.kind === 'organization'
    ? context.organizationId.toLowerCase()
    : null;
}

export async function readBotModeInForce(input: {
  readonly context: WorkspaceContext;
  readonly selected: WorkspaceContext;
  readonly scopeConfirmed: boolean;
  readonly preferencesFailed: boolean;
  readonly botMode: unknown;
  readonly personalDefault: unknown;
  readonly organizations: readonly {
    readonly id: string;
    readonly name: string;
  }[];
  readonly readOrganizations: () => Promise<unknown>;
}): Promise<RemoteBotMode> {
  const { context, selected, botMode, personalDefault } = input;
  const owning = organizationId(context);
  const current = organizationId(selected);
  const id = owning ?? current;
  const policies =
    id === null
      ? undefined
      : orgBotModePoliciesFromResponse(await input.readOrganizations());
  const known = [owning, current].every(
    (org) => org === null || policies?.has(org),
  );
  const resolve = (workspace: WorkspaceContext): EffectiveBotMode =>
    resolveBotMode({
      readFailed: !known || !input.scopeConfirmed || input.preferencesFailed,
      context: workspace,
      botMode,
      personalDefault,
      orgPolicy:
        workspace.kind === 'organization'
          ? policies?.get(workspace.organizationId.toLowerCase())
          : undefined,
    });
  const own = resolve(context);
  const { mode, source, cappedByOrg, unconfirmed } = isSameWorkspaceContext(
    context,
    selected,
  )
    ? own
    : lowerEffectiveBotMode(own, resolve(selected));
  const name =
    owning && current && owning !== current
      ? null
      : input.organizations.find((org) => org.id.toLowerCase() === id)?.name;
  return {
    mode,
    source,
    cappedByOrg,
    ...(unconfirmed === true ? { unconfirmed: true } : {}),
    org: id === null ? null : { name: name || 'your organization', known },
  };
}
