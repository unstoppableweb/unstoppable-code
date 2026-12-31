import { createContext, type ReactNode } from 'react';

export interface SavedWorkspaceLayout {
  readonly id: string;
  readonly name: string;
}

export interface WorkspaceLayouts {
  readonly scope: string;
  readonly saveHint: string;
  readonly applyWarning: string;
  readonly selection: {
    readonly read: () => string | null;
    readonly set: (id: string | null) => void;
  };
  readonly list: () => readonly SavedWorkspaceLayout[];
  readonly save: (name: string) => 'saved' | 'duplicate' | 'failed';
  readonly rename: (
    id: string,
    name: string,
  ) => 'saved' | 'duplicate' | 'failed';
  readonly remove: (id: string) => boolean;
  readonly apply: (
    target: 'initial' | 'saved' | SavedWorkspaceLayout,
  ) => Promise<boolean>;
  readonly previous: {
    readonly label: string;
    readonly read: () => Promise<string | null>;
  };
  readonly makeDefault?: {
    readonly label: string;
    readonly save: (id: string) => Promise<boolean>;
  };
}

export interface WorkspaceChromeSlots {
  readonly groupId: string;
  readonly leadingGroupId?: string;
  readonly leading?: ReactNode;
  readonly toggles: ReactNode;
  readonly layouts?: WorkspaceLayouts;
}
export const WorkspaceChrome = createContext<WorkspaceChromeSlots | null>(null);
