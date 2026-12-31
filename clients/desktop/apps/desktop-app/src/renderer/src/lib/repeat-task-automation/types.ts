import type { HomeComposerMode } from '@/stores/homeComposerStore';

export interface HomeTaskSnapshot {
  surface: 'page' | 'embedded';
  mode: HomeComposerMode;
  text: string;
  workspaceId: string | null;
  fileReferenceCount: number;
  attachmentCount: number;
  scheduled: boolean;
  linkTargetStatus: string;
  accountEpoch: number;
}
