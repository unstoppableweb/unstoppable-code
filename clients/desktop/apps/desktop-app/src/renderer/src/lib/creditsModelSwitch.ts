import type { ChatModel } from '@canopy/desktop-shared/types';

export interface CreditsModelSwitchTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export type CreditsModelSwitchResult = 'switched' | 'switch-failed';

export interface ContinueOnCreditsModelDeps {
  target: CreditsModelSwitchTarget;
  creditsModel: ChatModel;
  setModelAndWait: (
    model: ChatModel,
    target: CreditsModelSwitchTarget,
  ) => Promise<boolean>;
  enableSessionCreditsRouting: (target: CreditsModelSwitchTarget) => boolean;
}

export async function continueOnCreditsModel(
  deps: ContinueOnCreditsModelDeps,
): Promise<CreditsModelSwitchResult> {
  const { target, creditsModel, setModelAndWait, enableSessionCreditsRouting } =
    deps;
  let accepted: boolean;
  try {
    accepted = await setModelAndWait(creditsModel, target);
  } catch {
    return 'switch-failed';
  }
  if (!accepted) {
    return 'switch-failed';
  }
  return enableSessionCreditsRouting(target) ? 'switched' : 'switch-failed';
}
