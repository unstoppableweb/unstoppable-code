import {
  PIPELINE_PACKAGE_GRANTS,
  type CanopyCallerDescriptor,
  type PipelinePackageDismissalListParams,
  type PipelinePackageDismissalListResult,
  type PipelinePackageDismissalSetParams,
  type PipelinePackageDismissalSetResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';
import type { CanopyHandlerContext } from '../../../runtime/types';
import { pipelinePackageDismissalScopeKey } from './scope-key';
import {
  readPipelinePackageDismissals,
  writePipelinePackageDismissals,
} from './store';

export interface PipelinePackageDismissalHost {
  /** The data root the store lives under; never taken from a caller. */
  readonly dataRoot: string;
  /** Optional warning sink for refused saves against newer/unreadable stores. */
  readonly warn?: (message: string) => void;
}

export const PIPELINE_PACKAGE_DISMISSAL_CALLER_REFUSED_MESSAGE =
  'Package dismissals are kept only by the desktop app on this machine.';

const NEVER = { kind: 'never' } as const;

function isAllowedDesktopCaller(caller: CanopyCallerDescriptor): boolean {
  return (
    (caller.principalId === 'local-desktop-user' ||
      caller.principalId === 'local-user') &&
    caller.interfaceKind === 'desktop' &&
    !caller.clientInstanceId.startsWith('portal-session:')
  );
}

function admit(
  context: CanopyHandlerContext,
  grant: CanopyCallerDescriptor['grants'][number],
): void {
  if (
    isAllowedDesktopCaller(context.caller) &&
    context.caller.grants.includes(grant)
  ) {
    return;
  }
  throw new CanopyOperationError({
    kind: 'permission_denied',
    code: 'core.pipeline.callerRefused',
    message: PIPELINE_PACKAGE_DISMISSAL_CALLER_REFUSED_MESSAGE,
    retry: NEVER,
  });
}

export function createCorePipelinePackageDismissalHandlers(
  host: PipelinePackageDismissalHost,
): {
  'core.pipeline.package.dismissal.list': (
    params: PipelinePackageDismissalListParams,
    context: CanopyHandlerContext,
  ) => Promise<PipelinePackageDismissalListResult>;
  'core.pipeline.package.dismissal.set': (
    params: PipelinePackageDismissalSetParams,
    context: CanopyHandlerContext,
  ) => Promise<PipelinePackageDismissalSetResult>;
} {
  return {
    'core.pipeline.package.dismissal.list': async (params, context) => {
      admit(context, PIPELINE_PACKAGE_GRANTS.read);
      return readPipelinePackageDismissals(
        host.dataRoot,
        pipelinePackageDismissalScopeKey(params.scope),
      );
    },
    'core.pipeline.package.dismissal.set': async (params, context) => {
      admit(context, PIPELINE_PACKAGE_GRANTS.write);
      const outcome = await writePipelinePackageDismissals(
        host.dataRoot,
        pipelinePackageDismissalScopeKey(params.scope),
        params.dismissals,
        { ...(host.warn ? { warn: host.warn } : {}) },
      );
      return { outcome };
    },
  };
}
