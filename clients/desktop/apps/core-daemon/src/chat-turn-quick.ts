import {
  quickTurnModelOf,
  quickTurnThinkingLevel,
} from '@canopy/core-runtime/node/chat/quick-turn';
import type {
  CoreChatTurnLaunchIntent,
  WorkerAgentTurnLaunch,
} from '@canopy/protocol/canopy-core';
import { isCodexModelAvailableToAccount } from '@canopy/protocol/models';
import {
  daemonModelContextWindow,
  daemonModelPin,
} from './preference-model-facts';

export type DaemonQuickTurn = NonNullable<
  WorkerAgentTurnLaunch['model']['quick']
>;

const DEFAULT_THINKING = 'high';

export const quickLaunchModel = (
  harness: string,
  quick: DaemonQuickTurn | undefined,
): Partial<WorkerAgentTurnLaunch['model']> => {
  if (!quick) return {};
  return harness === 'claude' || harness === 'codex'
    ? { quick }
    : { thinkingLevel: quick.thinkingLevel };
};

const resolveAlias = (model: string): string =>
  daemonModelPin(model)?.id ?? model;

export async function quickTurnSettings(
  { model }: Pick<CoreChatTurnLaunchIntent, 'model'>,
  {
    codexAccountModels,
    mayRun,
  }: {
    readonly codexAccountModels: () => Promise<ReadonlySet<string> | null>;
    readonly mayRun: (model: string) => Promise<boolean>;
  },
): Promise<DaemonQuickTurn> {
  const { selectedModelId, speed, thinkingLevel } = model;
  const pin =
    selectedModelId === null ? undefined : daemonModelPin(selectedModelId);
  const candidate =
    pin && speed !== 'ultrafast'
      ? quickTurnModelOf(pin.id, pin.harness, {
          resolveAlias,
          contextWindow: daemonModelContextWindow,
        })
      : undefined;
  const accountHasIt =
    candidate !== undefined &&
    (pin?.harness !== 'codex' ||
      isCodexModelAvailableToAccount(candidate, await codexAccountModels()));
  return {
    model: accountHasIt && (await mayRun(candidate)) ? candidate : null,
    thinkingLevel: quickTurnThinkingLevel(thinkingLevel ?? DEFAULT_THINKING),
    fast: pin?.harness === 'codex' && speed !== 'ultrafast',
  };
}
