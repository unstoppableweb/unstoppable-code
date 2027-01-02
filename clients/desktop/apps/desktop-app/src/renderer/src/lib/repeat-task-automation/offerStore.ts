import { create } from 'zustand';
import type { AutomationDraftSeed } from '@/lib/workflows/edit-target';

export interface RepeatTaskOffer {
  entryId: string;
  accountEpoch: number;
  seed: AutomationDraftSeed;
}

interface RepeatTaskOfferState {
  offer: RepeatTaskOffer | null;
}

export const useRepeatTaskOfferStore = create<RepeatTaskOfferState>(() => ({
  offer: null,
}));
