import { canopyPermissionDeniedError } from '@canopy/core-runtime/runtime/errors';
import { CANOPY_TOOL_AUTO_ARCHIVE_PRINCIPAL_ID } from '@canopy/execution-engine/node/canopy-tools/auto-archive';
import {
  CoreChatUpdateParamsSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';

const AGENT_AUTO_ARCHIVE_PRINCIPAL_ID = CANOPY_TOOL_AUTO_ARCHIVE_PRINCIPAL_ID;

export function assertAutoArchivePatchOnly(
  caller: CanopyCallerDescriptor,
  params: unknown,
): void {
  if (caller.principalId !== AGENT_AUTO_ARCHIVE_PRINCIPAL_ID) return;
  const parsed = CoreChatUpdateParamsSchema.safeParse(params);
  const action = parsed.success ? parsed.data.action : undefined;
  if (
    action?.type === 'chat.patch_tab_settings' &&
    action.fileRef === undefined &&
    action.expectedPendingPlanExitRequestId === undefined &&
    action.expectedPluginSelections === undefined &&
    Object.keys(action.patch).length === 1 &&
    'autoArchive' in action.patch
  )
    return;
  throw canopyPermissionDeniedError(
    'SetAutoArchive may only set the auto-archive marker.',
  );
}
