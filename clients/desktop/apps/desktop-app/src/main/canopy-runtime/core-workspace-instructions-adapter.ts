import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  createCoreWorkspaceInstructionsHandlers,
  type CoreWorkspaceInstructionsHandlers,
  type CoreWorkspaceInstructionsHost,
} from '@canopy/core-runtime/node/workspace/workspace-instructions';
import { IdentifierValidationError } from '../lib/identifier-validation-error';
import {
  loadWorkspaceClaudeMd,
  saveWorkspaceClaudeMd,
} from '../lib/workspace-claude-md';
import { withDaemonWorkspaceInstructions } from '../lib/daemon-workspace-instructions-route';
import { recordWorkspaceCrudTelemetry } from '../lib/desktop-telemetry';

export function workspaceInstructionsTelemetrySource(
  caller: Pick<CanopyCallerDescriptor, 'interfaceKind'>,
): string {
  return caller.interfaceKind === 'portal' ? 'portal' : 'claude_md';
}

export const desktopWorkspaceInstructionsHost: CoreWorkspaceInstructionsHost = {
  read: loadWorkspaceClaudeMd,
  write: (workspaceId, content, caller) =>
    saveWorkspaceClaudeMd(
      workspaceId,
      content,
      workspaceInstructionsTelemetrySource(caller),
    ),
  isInvalidWorkspaceId: (error) => error instanceof IdentifierValidationError,
};

export function createCoreWorkspaceInstructionsAdapter(
  host: CoreWorkspaceInstructionsHost = desktopWorkspaceInstructionsHost,
): CoreWorkspaceInstructionsHandlers {
  if (host === desktopWorkspaceInstructionsHost)
    return withDaemonWorkspaceInstructions(
      createCoreWorkspaceInstructionsHandlers(host),
      (workspaceId, caller) =>
        recordWorkspaceCrudTelemetry({
          action: 'update',
          workspaceId,
          source: workspaceInstructionsTelemetrySource(caller),
        }),
    );
  return createCoreWorkspaceInstructionsHandlers(host);
}
