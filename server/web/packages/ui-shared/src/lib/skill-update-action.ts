export type SkillUpdateError =
  | { kind: 'check-failed'; detail?: string }
  | { kind: 'update-failed'; detail?: string; recorded?: true }
  | { kind: 'missing-source' };

export type SkillUpdateAction =
  | {
      status: 'ready';
      updateAvailable: boolean;
      pending: 'none' | 'checking' | 'applying';
      checkedAt?: number;
      error?: SkillUpdateError;
      onCheck: () => void;
      onApply: () => void;
    }
  | {
      status: 'blocked';
      updateAvailable: boolean;
      reason: string;
    };
