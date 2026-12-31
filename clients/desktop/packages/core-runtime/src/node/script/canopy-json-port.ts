import type {
  ApprovalMode,
  ApprovalRule,
} from '@canopy/protocol/approval-policy';
import type { HookAction } from '../workspace/workspace-config-types';
import type { ScriptSourceMap } from './definitions';

export interface CanopyJsonRepoEntryView {
  readonly id: string;
  readonly url?: string;
  readonly scripts?: ScriptSourceMap;
  readonly hooks?: Readonly<Record<string, HookAction[] | null>>;
}

export interface CanopyJsonScriptsView {
  readonly scripts?: ScriptSourceMap;
  readonly hooks?: Readonly<Record<string, HookAction[]>>;
  readonly repos?: readonly CanopyJsonRepoEntryView[];
  readonly approvals?: {
    readonly defaultMode?: ApprovalMode;
    readonly rules?: readonly ApprovalRule[];
  };
}

export type CanopyJsonReadVerdict =
  | { readonly kind: 'missing' }
  | {
      readonly kind: 'valid';
      readonly path: string;
      readonly file: CanopyJsonScriptsView;
      readonly approvalRulesSkipped?: boolean;
    }
  | {
      readonly kind: 'invalid';
      readonly path: string;
      readonly message: string;
      readonly unsafe?: boolean;
    };

export type CanopyJsonCandidateRead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'present'; readonly file: CanopyJsonScriptsView };

export interface CanopyJsonSourcePort {
  candidates(dirPath: string): readonly string[];
  read(dirPath: string): Promise<CanopyJsonReadVerdict>;
  readCandidate(filePath: string): Promise<CanopyJsonCandidateRead>;
  repoEntry(
    rootFile: CanopyJsonScriptsView,
    repoId: string,
  ): CanopyJsonRepoEntryView | undefined;
}
