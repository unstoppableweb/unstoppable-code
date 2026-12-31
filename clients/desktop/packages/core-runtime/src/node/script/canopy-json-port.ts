/**
 * CAN-7973: the canopy.json reads the daemon's script definition host needs.
 * core-runtime may not import desktop-shared, so each process fills this port:
 * the daemon with desktop-shared's canopy-json functions until that parse
 * moves to @canopy/protocol. The verdicts follow desktop-shared's
 * readCanopyJson: no file is missing, and a file that fails validation is
 * invalid as a whole.
 */
import type {
  ApprovalMode,
  ApprovalRule,
} from '@canopy/protocol/approval-policy';
import type { HookAction } from '../workspace/workspace-config-types';
import type { ScriptSourceMap } from './definitions';

export interface CanopyJsonRepoEntryView {
  readonly id: string;
  /** The repository's remote, which a source overlay records (CAN-8809). */
  readonly url?: string;
  readonly scripts?: ScriptSourceMap;
  /** The repository's manifest hooks, a hook source layer (CAN-9076). */
  readonly hooks?: Readonly<Record<string, HookAction[] | null>>;
}

export interface CanopyJsonScriptsView {
  readonly scripts?: ScriptSourceMap;
  /** Source-controlled hooks, a hook source layer (CAN-9076). */
  readonly hooks?: Readonly<Record<string, HookAction[]>>;
  readonly repos?: readonly CanopyJsonRepoEntryView[];
  /** Repo-committed approval defaults and deny rules (CAN-3166). */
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
    }
  | {
      readonly kind: 'invalid';
      readonly path: string;
      readonly message: string;
      /** True when the candidate was refused before parse (symlink, non-regular, or oversized). */
      readonly unsafe?: boolean;
    };

export type CanopyJsonCandidateRead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'present'; readonly file: CanopyJsonScriptsView };

export interface CanopyJsonSourcePort {
  /** The directory's config file candidates, in brand order. */
  candidates(dirPath: string): readonly string[];
  read(dirPath: string): Promise<CanopyJsonReadVerdict>;
  /**
   * One candidate file, as the desktop's per-layer reads see it: missing when
   * it doesn't exist, otherwise parsed and validated. A file that fails throws
   * the parse or validation error itself, unwrapped.
   */
  readCandidate(filePath: string): Promise<CanopyJsonCandidateRead>;
  /** The manifest's entry for `repoId`. */
  repoEntry(
    rootFile: CanopyJsonScriptsView,
    repoId: string,
  ): CanopyJsonRepoEntryView | undefined;
}
