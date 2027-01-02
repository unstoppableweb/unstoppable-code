import { cloudAccountMayRequireGateway } from '@canopy/core-runtime/node/cloud-account/availability';
import type { CloudAccountRecord } from '@canopy/core-runtime/node/cloud-account/record';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  accountUsesDeviceModelGatewayRecord,
  readGatewayMarkerRequirement,
  type DaemonConnectorReadDecisionDeps,
  type DeviceGatewayOnlyModeSource,
} from './connector-read-helper-policy';
import { resolveWorkspaceOwnerBindingFromDataRoot } from './telemetry-sync/data-root-readers';

export interface DaemonGatewayRequirementDeps {
  readonly dataRoot: string;
  readonly deviceGatewayOnlyMode: Pick<
    DeviceGatewayOnlyModeSource,
    'read' | 'readRequirement'
  >;
}

export async function requiresGateway(
  deps: DaemonGatewayRequirementDeps,
  {
    owner,
    record,
  }: { readonly owner: WorkOwner; readonly record: CloudAccountRecord | null },
): Promise<boolean | 'unread'> {
  const required = record
    ? cloudAccountMayRequireGateway(record, owner)
    : await readGatewayMarkerRequirement(deps.dataRoot, owner, 'owner');
  if (required === true) return true;
  const onDevice =
    owner.kind === 'personal' &&
    accountUsesDeviceModelGatewayRecord(record) &&
    (await (deps.deviceGatewayOnlyMode.readRequirement?.() ??
      deps.deviceGatewayOnlyMode.read()));
  return onDevice || required;
}

export type DaemonTurnGatewayRequirement = (
  workspaceId: string,
  executionContext: string | null,
) => Promise<boolean | 'unread'>;

export function createDaemonTurnGatewayRequirement(
  deps: DaemonGatewayRequirementDeps &
    Pick<DaemonConnectorReadDecisionDeps, 'cloudAccount'>,
): DaemonTurnGatewayRequirement {
  return async (workspaceId, executionContext) => {
    try {
      const bound = await resolveWorkspaceOwnerBindingFromDataRoot(
        deps.dataRoot,
        { projectId: workspaceId, worktreeId: '' },
      );
      if (bound.kind !== 'personal' && bound.kind !== 'organization')
        return 'unread';
      const owners: WorkOwner[] = [
        bound.kind === 'personal'
          ? { kind: 'personal' }
          : {
              kind: 'organization',
              organizationId: bound.binding.organizationId,
            },
      ];
      const sent =
        executionContext === null
          ? null
          : parseWorkspaceContext(executionContext);
      if (sent?.kind === 'organization') owners.push(sent);
      const read = await deps.cloudAccount()?.read({ settleMutations: true });
      const record = read?.kind === 'ok' ? read.record : null;
      const answers = await Promise.all(
        owners.map((owner) => requiresGateway(deps, { owner, record })),
      );
      return answers.includes(true) || (answers.includes('unread') && 'unread');
    } catch {
      return 'unread';
    }
  };
}
