import type { ActivationCampaignId } from '@canopy/desktop-shared/types';
import { hasEverSentChatMessage } from '../../lib/chat-history-scan';
import { hasInstalledCapability } from './installed-capability';
import { migrateLegacyChecklistSignals } from './legacy-checklist-migration';
import {
  latchActivationSignal,
  readActivationJourneyState,
} from './journey-state';

export function latchFirstTaskSubmitted(now: string): Promise<void> {
  return latchActivationSignal('first-task-submitted', now).then(
    () => undefined,
    () => undefined,
  );
}

export function latchMobilePaired(now: string): Promise<void> {
  return latchActivationSignal('mobile-paired', now).then(
    () => undefined,
    () => undefined,
  );
}

export async function hasSubmittedFirstTask(): Promise<boolean> {
  const state = await readActivationJourneyState();
  if (state.signals['first-task-submitted'] !== undefined) return true;
  return hasEverSentChatMessage();
}

export async function hasEverPairedMobile(): Promise<boolean> {
  const state = await readActivationJourneyState();
  return state.signals['mobile-paired'] !== undefined;
}

export async function hasMeaningfullyActivated(
  campaignId?: ActivationCampaignId,
): Promise<boolean> {
  if (await hasSubmittedFirstTask()) return true;
  let state = await readActivationJourneyState();
  if (
    state.signals['tool-connected'] !== undefined ||
    state.signals['capability-installed'] !== undefined
  )
    return true;
  let capabilityError: Error | undefined;
  try {
    if (await hasInstalledCapability()) {
      await latchActivationSignal(
        'capability-installed',
        new Date().toISOString(),
      ).catch(() => undefined);
      return true;
    }
  } catch (error) {
    capabilityError =
      error instanceof Error
        ? error
        : new Error('Installed capability probe failed.');
  }
  try {
    await migrateLegacyChecklistSignals();
  } catch (error) {
    if (campaignId === 'activation-mobile') return false;
    throw error;
  }
  state = await readActivationJourneyState();
  if (
    state.signals['first-task-submitted'] !== undefined ||
    state.signals['tool-connected'] !== undefined ||
    state.signals['capability-installed'] !== undefined
  )
    return true;
  if (capabilityError !== undefined && campaignId !== 'activation-mobile')
    throw capabilityError;
  return false;
}

export async function isCampaignEligible(
  campaignId: ActivationCampaignId,
): Promise<boolean> {
  switch (campaignId) {
    case 'activation-marketplace': {
      await migrateLegacyChecklistSignals();
      const state = await readActivationJourneyState();
      if (state.signals['capability-installed'] !== undefined) return false;
      if (!(await hasInstalledCapability())) return true;
      await latchActivationSignal(
        'capability-installed',
        new Date().toISOString(),
      );
      return false;
    }
    case 'activation-first-task':
      return !(await hasSubmittedFirstTask());
    case 'activation-mobile':
      return !(await hasEverPairedMobile());
    case 'activation-role-branch':
      return true;
  }
}
