import { create } from 'zustand';
import type {
  OsNotificationOptInResponse,
  PreferencesData,
  PreferencesLoadResult,
} from '@canopy/desktop-shared/types';

export type OsNotificationOfferEligibility =
  | 'unknown'
  | 'eligible'
  | 'answered';

export type OsNotificationOfferChoice = 'enable' | 'dismiss';

export type OsNotificationOfferSuggestionsGate = 'unknown' | 'on' | 'off';

export interface OsNotificationOfferState {
  eligibility: OsNotificationOfferEligibility;
  suggestionsGate: OsNotificationOfferSuggestionsGate;
  pending: boolean;
  answering: OsNotificationOfferChoice | null;
  answerChoice: OsNotificationOfferChoice | null;
  saveFailed: boolean;
  answerTimestamp: string | null;
}

const INITIAL_STATE: OsNotificationOfferState = {
  eligibility: 'unknown',
  suggestionsGate: 'unknown',
  pending: false,
  answering: null,
  answerChoice: null,
  saveFailed: false,
  answerTimestamp: null,
};

export const useOsNotificationOfferStore = create<OsNotificationOfferState>(
  () => ({ ...INITIAL_STATE }),
);

let answerGeneration = 0;
let savingAnswerTimestamp: string | null = null;

type OfferPreferences = Partial<
  Pick<PreferencesData, 'osNotifications' | 'osNotificationOfferAnsweredAt'>
> &
  Pick<PreferencesLoadResult, '__error'>;

function isAnswered(preferences: OfferPreferences): boolean {
  return (
    preferences.osNotificationOfferAnsweredAt !== undefined ||
    preferences.osNotifications?.enabled === true
  );
}

function markAnswered(): void {
  useOsNotificationOfferStore.setState({
    eligibility: 'answered',
    pending: false,
    answering: null,
    answerChoice: null,
    saveFailed: false,
    answerTimestamp: null,
  });
}

export function applyOsNotificationOfferPreferences(
  preferences: OfferPreferences,
): void {
  const state = useOsNotificationOfferStore.getState();
  if (isAnswered(preferences)) {
    if (
      savingAnswerTimestamp !== null &&
      (preferences.osNotifications?.enabled === true ||
        preferences.osNotificationOfferAnsweredAt !== savingAnswerTimestamp)
    ) {
      cancelOsNotificationOfferOptIn();
    }
    markAnswered();
    return;
  }
  if (state.eligibility === 'answered') return;
  if (preferences.__error !== undefined) return;
  if (preferences.osNotifications === undefined) return;
  if (state.eligibility === 'unknown') {
    useOsNotificationOfferStore.setState({ eligibility: 'eligible' });
  }
}

export function noteOsNotificationOfferCompletion(
  windowFocused: boolean,
): void {
  if (windowFocused) return;
  const state = useOsNotificationOfferStore.getState();
  if (state.suggestionsGate !== 'on') return;
  if (state.eligibility !== 'eligible' || state.pending) return;
  useOsNotificationOfferStore.setState({ pending: true });
}

export function setOsNotificationOfferSuggestionsGate(
  enabled: boolean | null,
): void {
  if (enabled === null) return;
  const state = useOsNotificationOfferStore.getState();
  if (enabled) {
    if (state.suggestionsGate !== 'on') {
      useOsNotificationOfferStore.setState({ suggestionsGate: 'on' });
    }
    return;
  }
  useOsNotificationOfferStore.setState({
    suggestionsGate: 'off',
    ...(state.answering === null
      ? {
          pending: false,
          answerChoice: null,
          saveFailed: false,
          answerTimestamp: null,
        }
      : {}),
  });
}

export function markOsNotificationOfferAnswered(): void {
  cancelOsNotificationOfferOptIn();
  markAnswered();
}

export function cancelOsNotificationOfferOptIn(): void {
  answerGeneration += 1;
}

export type OsNotificationOfferAnswerResult =
  | { kind: 'ignored' }
  | { kind: 'save-failed' }
  | { kind: 'dismissed' }
  | { kind: 'enabled'; optIn: OsNotificationOptInResponse }
  | { kind: 'opt-in-failed' };

export async function answerOsNotificationOffer(
  choice: OsNotificationOfferChoice,
): Promise<OsNotificationOfferAnswerResult> {
  const state = useOsNotificationOfferStore.getState();
  if (
    state.answering !== null ||
    state.eligibility !== 'eligible' ||
    !state.pending
  ) {
    return { kind: 'ignored' };
  }
  const answerTimestamp = state.answerTimestamp ?? new Date().toISOString();
  const answerChoice = state.answerChoice ?? choice;
  const generation = answerGeneration;
  savingAnswerTimestamp = answerTimestamp;
  useOsNotificationOfferStore.setState({
    answering: answerChoice,
    answerChoice,
    saveFailed: false,
    answerTimestamp,
  });

  try {
    await window.api.savePreferences({
      osNotificationOfferAnsweredAt: answerTimestamp,
    });
  } catch {
    if (useOsNotificationOfferStore.getState().eligibility !== 'answered') {
      useOsNotificationOfferStore.setState({
        answering: null,
        saveFailed: true,
      });
    }
    return { kind: 'save-failed' };
  } finally {
    savingAnswerTimestamp = null;
  }

  markAnswered();
  if (generation !== answerGeneration) return { kind: 'ignored' };
  if (answerChoice === 'dismiss') return { kind: 'dismissed' };

  try {
    const optIn = await window.api.optInToOsNotifications();
    return { kind: 'enabled', optIn };
  } catch {
    return { kind: 'opt-in-failed' };
  }
}
