import { create } from 'zustand';

interface LoginScopeState {
  answered: Readonly<Record<string, true>>;
  kept: Readonly<Record<string, { agentAccessRestored: boolean }>>;
  operations: Readonly<Record<string, string>>;
  operationFor: (handoffId: string) => string;
  answer: (handoffId: string) => void;
  keep: (browserId: string, agentAccessRestored: boolean) => void;
  closeKept: (browserId: string) => void;
}

export const useLoginScopeStore = create<LoginScopeState>((set, get) => ({
  answered: {},
  kept: {},
  operations: {},
  operationFor: (handoffId): string => {
    const existing = get().operations[handoffId];
    if (existing) return existing;
    const operationId = crypto.randomUUID();
    set((state) => ({
      operations: { ...state.operations, [handoffId]: operationId },
    }));
    return operationId;
  },
  answer: (handoffId): void =>
    set((state) => ({ answered: { ...state.answered, [handoffId]: true } })),
  keep: (browserId, agentAccessRestored): void =>
    set((state) => ({
      kept: { ...state.kept, [browserId]: { agentAccessRestored } },
    })),
  closeKept: (browserId): void =>
    set((state) => {
      const kept = { ...state.kept };
      Reflect.deleteProperty(kept, browserId);
      return { kept };
    }),
}));
