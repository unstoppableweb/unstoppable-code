import type { PreferencesData } from '@canopy/protocol/preferences';

import { untilCallAborted } from '../../../runtime/until-call-aborted';
import { isRecord } from '../../type-guards';
import type {
  AgentHostResultOf,
  AgentHostSelfCustodyHandler,
} from './self-custody-handlers';

/*
 * The daemon's own answer to `owner.model.default` when it was started with
 * daemon custody (CAN-10760): the native Claude lane of Electron main's
 * `answerDaemonModelDefault`, over the preferences the daemon owns.
 *
 * It answers the model main would pick, or none. Main can also move to
 * another lane (Codex, AI Credits, a gateway) or replace a saved default its
 * catalog can't run; here each of those is `selection: null`, so the turn is
 * refused rather than run on a model or login the user did not choose.
 */

/**
 * The one default. Preference normalization makes every new chat, Cowork
 * included, start on it (`projectTaskModelChoices`), so main's chat and
 * worktree lanes read the same model and the workspace changes nothing.
 */
export type ModelDefaultPreferences = Pick<
  PreferencesData,
  'defaultWorktreeModelByProvider'
>;

/** Why there is no default model. */
export type DaemonNoModelCause =
  /** Not a Claude turn. */
  | 'provider'
  | 'preferences'
  /** `requireClaudeOwnLogin` rejected, with this error. */
  | 'login'
  /** The saved default is not a native Claude model. */
  | 'model'
  | 'deadline';

export interface DaemonModelDefaultOptions {
  /** `undefined` when the saved preferences can't be read. */
  readonly readPreferences: () => Promise<ModelDefaultPreferences | undefined>;
  /**
   * Rejects unless a Claude turn in this workspace would run on Claude's own
   * subscription login: no API key, account proxy, model gateway or AI
   * Credits. What can't be told rejects too.
   */
  readonly requireClaudeOwnLogin: (
    workspaceId: string,
    signal: AbortSignal,
  ) => Promise<void>;
  /** Whether the daemon knows the model as a native Claude one. */
  readonly isNativeClaudeModel: (model: string) => boolean;
  /**
   * Told once why a request got no model, unless its caller cancelled it. The
   * error may name a path or a credential: never log it as it is.
   */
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
    if (request.provider !== 'claude') return none('provider');
    let preferences: ModelDefaultPreferences | undefined;
    try {
      preferences = await untilCallAborted(options.readPreferences(), signal);
    } catch {
      // Reported below, as preferences that read as nothing.
    }
    if (!preferences) return none('preferences');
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
