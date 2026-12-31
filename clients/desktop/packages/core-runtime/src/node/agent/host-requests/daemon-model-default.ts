import type { PreferencesData } from '@canopy/protocol/preferences';

import { untilCallAborted } from '../../../runtime/until-call-aborted';
import { isRecord } from '../../type-guards';
import type {
  AgentHostResultOf,
  AgentHostSelfCustodyHandler,
} from './self-custody-handlers';

export type ModelDefaultPreferences = Pick<
  PreferencesData,
  'defaultWorktreeProvider' | 'defaultWorktreeModelByProvider'
>;

export type DaemonNoModelCause =
  | 'provider'
  | 'preferences'
  | 'login'
  | 'model'
  | 'deadline';

export interface DaemonModelDefaultOptions {
  readonly readPreferences: () => Promise<ModelDefaultPreferences | undefined>;
  readonly requireClaudeOwnLogin: (
    workspaceId: string,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly isNativeClaudeModel: (model: string) => boolean;
  readonly onNoModel?: (cause: DaemonNoModelCause, error?: unknown) => void;
}

const NONE: AgentHostResultOf<'owner.model.default'> = {
  status: 'model.default',
  selection: null,
};

export function createDaemonModelDefaultHandler(
  options: DaemonModelDefaultOptions,
): AgentHostSelfCustodyHandler<'owner.model.default'> {
  return async (request, signal) => {
    const none = (cause: DaemonNoModelCause, error?: unknown): typeof NONE => {
      const reason: unknown = signal.reason;
      if (!signal.aborted) options.onNoModel?.(cause, error);
      else if (isRecord(reason) && reason.name === 'TimeoutError')
        options.onNoModel?.('deadline');
      return NONE;
    };
    if (request.provider !== undefined && request.provider !== 'claude')
      return none('provider');
    let preferences: ModelDefaultPreferences | undefined;
    try {
      preferences = await untilCallAborted(options.readPreferences(), signal);
    } catch {}
    if (!preferences) return none('preferences');
    if ((request.provider ?? preferences.defaultWorktreeProvider) !== 'claude')
      return none('provider');
    try {
      await untilCallAborted(
        options.requireClaudeOwnLogin(request.workspaceId, signal),
        signal,
      );
    } catch (error) {
      return none('login', error);
    }
    const { model } = preferences.defaultWorktreeModelByProvider.claude;
    return options.isNativeClaudeModel(model)
      ? { status: 'model.default', selection: { model, provider: 'claude' } }
      : none('model');
  };
}
