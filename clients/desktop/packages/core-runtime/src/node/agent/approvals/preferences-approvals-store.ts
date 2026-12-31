import { join } from 'node:path';
import {
  DEFAULT_APPROVAL_DEFAULTS,
  createDefaultApprovalDefaults,
  createFailClosedApprovalDefaults,
  normalizeApprovalRules,
  type ApprovalDefaults,
  type ApprovalRule,
} from '@canopy/protocol/approval-policy';
import { readPreferencesEnvelopeRecord } from '@canopy/protocol/preferences';
import { isStorageOutcomeUnknownError } from '../../../storage';
import type { ConfigCommitEvents } from '../../preferences/commit-events';
import type { DaemonStoredPreferences } from '../../preferences/daemon-document';
import { normalizeApprovalDefaults } from '../../preferences/domain/model-normalizers';
import { documentGeneration } from '../../preferences/generation';
import type { PreferencesRepository } from '../../preferences/repository';
import { isRecord } from '../../w5/commit-log/is-record';
import {
  approvalDefaultsFromPreferences,
  leastPermissiveDefaults,
  narrowsFileWriteRules,
  unifyApprovalDefaults,
  unionDenies,
  type ApprovalRuleRevisions,
  type ApprovalsFileIo,
} from './approvals-persistence';

export interface ApprovalPreferencesSnapshot {
  readonly authority: 'ok' | 'absent' | 'unreadable';
  readonly globalApprovalRules: ApprovalRule[];
  readonly approvalDefaults: ApprovalDefaults;
}

export interface PreferencesApprovalsStore {
  readApprovalPreferences(): Promise<ApprovalPreferencesSnapshot>;
  updateGlobalApprovalRules(
    mutate: (existing: readonly ApprovalRule[]) => ApprovalRule[],
  ): Promise<ApprovalRule[]>;
}

/**
 * The daemon's canonical preferences write path: the repository queue that
 * serves `core.config.update`, its write latch, and its `core.config` commit
 * event publisher.
 */
export interface PreferencesApprovalsWritePath {
  readonly repository: Pick<
    PreferencesRepository<DaemonStoredPreferences>,
    'update'
  >;
  readonly events: Pick<ConfigCommitEvents, 'committed'>;
  /** Throws when the preferences write latch refuses writes. */
  readonly admitWrite: () => void;
}

export interface PreferencesApprovalsStoreOptions {
  readonly dataRoot: string;
  readonly io: ApprovalsFileIo;
  readonly revisions: ApprovalRuleRevisions;
  /**
   * Where the daemon serves the preferences document, global rule writes go
   * through its queue and publish `core.config.committed`. Without it (the
   * daemon does not own preferences), global rule writes are refused.
   */
  readonly writePath?: PreferencesApprovalsWritePath;
  readonly logError?: (message: string, error: unknown) => void;
}

/** Global rule writes refused because this core does not keep preferences. */
export class GlobalApprovalRulesWriteUnavailableError extends Error {
  constructor() {
    super(
      'This core does not keep preferences, so global approval rules cannot be saved here.',
    );
    this.name = 'GlobalApprovalRulesWriteUnavailableError';
  }
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function extractApprovalFields(record: Record<string, unknown>): {
  globalApprovalRules: ApprovalRule[];
  approvalDefaults: ApprovalDefaults;
} {
  return {
    globalApprovalRules: normalizeApprovalRules(record.globalApprovalRules),
    approvalDefaults: unifyApprovalDefaults(
      normalizeApprovalDefaults(
        record.approvalDefaults,
        DEFAULT_APPROVAL_DEFAULTS,
      ),
    ),
  };
}

/**
 * Durable reader and global-rule updater for `preferences.json` under
 * `dataRoot`. Reads come straight from the file; global rule writes go
 * through the daemon's preferences repository (`writePath`).
 *
 * Security & recovery invariants:
 * - Distinguishes a truly fresh profile (neither `preferences.json` nor
 *   `preferences.last-good.json` exists) from a lost primary with existing
 *   `preferences.last-good.json` recovery state (which fails closed to `'ask'`
 *   defaults and preserves deny-only rules from `last-good`).
 * - Global rule writes share the queue, write latch, generation + last-good
 *   commit protocol (CAN-5154) and `core.config.committed` publisher of
 *   `core.config.update`, so a concurrent settings save can neither restore a
 *   removed allow rule nor be discarded by the rule write, and Electron
 *   re-reads its preferences after every committed rule change.
 * - Refuses global rule writes where the daemon does not keep preferences.
 */
export function createPreferencesApprovalsStore(
  options: PreferencesApprovalsStoreOptions,
): PreferencesApprovalsStore {
  const { dataRoot, io, revisions, writePath, logError } = options;
  const preferencesPath = join(dataRoot, 'preferences.json');
  const lastGoodPath = join(dataRoot, 'preferences.last-good.json');
  /**
   * Inspects `preferences.last-good.json`:
   * - `absent`: ENOENT (truly no last-good file).
   * - `present`: file exists (even if unreadable/corrupt); carries any deny
   *   rules we could parse so degraded reads never drop known denies, plus the
   *   parsed generation floor (null if invalid/unreadable).
   */
  async function inspectLastGood(): Promise<
    | { readonly status: 'absent' }
    | {
        readonly status: 'present';
        readonly denyRules: ApprovalRule[];
        readonly generationFloor: number | null;
      }
  > {
    let raw: string;
    try {
      raw = await io.readText(lastGoodPath);
    } catch (error) {
      if (isEnoent(error)) {
        return { status: 'absent' };
      }
      return { status: 'present', denyRules: [], generationFloor: null };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Unparseable last-good cannot be restored by recovery, so floor is 0,
      // but the file still exists so a missing primary is NOT a fresh profile.
      return { status: 'present', denyRules: [], generationFloor: 0 };
    }
    const generationFloor = isRecord(parsed) ? documentGeneration(parsed) : 0;
    const record = readPreferencesEnvelopeRecord(parsed);
    const denyRules = record
      ? normalizeApprovalRules(record.globalApprovalRules).filter(
          (rule) => rule.behavior === 'deny',
        )
      : [];
    return { status: 'present', denyRules, generationFloor };
  }

  async function readRawPreferences(): Promise<
    | {
        readonly authority: 'ok';
        readonly envelope: Record<string, unknown>;
        readonly record: Record<string, unknown>;
        readonly generation: number;
        readonly globalApprovalRules: ApprovalRule[];
        readonly approvalDefaults: ApprovalDefaults;
      }
    | { readonly authority: 'absent' }
    | {
        readonly authority: 'unreadable';
        readonly fallbackDenies: ApprovalRule[];
      }
  > {
    try {
      const raw = await io.readText(preferencesPath);
      const parsed: unknown = JSON.parse(raw);
      const record = readPreferencesEnvelopeRecord(parsed);
      if (!isRecord(parsed) || record === null) {
        const lastGood = await inspectLastGood();
        return {
          authority: 'unreadable',
          fallbackDenies:
            lastGood.status === 'present' ? lastGood.denyRules : [],
        };
      }
      const generation = documentGeneration(parsed);
      if (generation === null) {
        const lastGood = await inspectLastGood();
        return {
          authority: 'unreadable',
          fallbackDenies:
            lastGood.status === 'present' ? lastGood.denyRules : [],
        };
      }
      const fields = extractApprovalFields(record);
      return {
        authority: 'ok',
        envelope: parsed,
        record,
        generation,
        ...fields,
      };
    } catch (error) {
      if (isEnoent(error)) {
        // Distinguish a genuinely fresh profile from a missing primary where
        // recovery state (`preferences.last-good.json`) already exists.
        const lastGood = await inspectLastGood();
        if (lastGood.status === 'absent') {
          return { authority: 'absent' };
        }
        return {
          authority: 'unreadable',
          fallbackDenies: lastGood.denyRules,
        };
      }
      logError?.('Ignoring unreadable preferences.json for approvals', error);
      const lastGood = await inspectLastGood();
      return {
        authority: 'unreadable',
        fallbackDenies: lastGood.status === 'present' ? lastGood.denyRules : [],
      };
    }
  }

  return {
    async readApprovalPreferences(): Promise<ApprovalPreferencesSnapshot> {
      const { value: raw, confirmed } =
        await revisions.readPreferencesApprovalAuthority(readRawPreferences);
      if (raw.authority === 'absent') {
        const defaults = createDefaultApprovalDefaults();
        return {
          authority: 'absent',
          globalApprovalRules:
            confirmed === undefined
              ? []
              : unionDenies(confirmed.globalApprovalRules),
          approvalDefaults:
            confirmed === undefined
              ? defaults
              : leastPermissiveDefaults(defaults, confirmed.approvalDefaults),
        };
      }
      if (raw.authority === 'unreadable') {
        const defaults = approvalDefaultsFromPreferences(null);
        return {
          authority: 'unreadable',
          globalApprovalRules:
            confirmed === undefined
              ? raw.fallbackDenies
              : unionDenies(raw.fallbackDenies, confirmed.globalApprovalRules),
          approvalDefaults:
            confirmed === undefined
              ? defaults
              : leastPermissiveDefaults(defaults, confirmed.approvalDefaults),
        };
      }
      const defaults = approvalDefaultsFromPreferences({
        approvalDefaults: raw.approvalDefaults,
      });
      const globalRules =
        confirmed === undefined
          ? raw.globalApprovalRules
          : [
              ...raw.globalApprovalRules.filter(
                (rule) =>
                  rule.behavior === 'deny' ||
                  confirmed.globalApprovalRules.some(
                    (prev) =>
                      prev.behavior === 'allow' &&
                      JSON.stringify(prev) === JSON.stringify(rule),
                  ),
              ),
              ...unionDenies(confirmed.globalApprovalRules).filter(
                (deny) =>
                  !raw.globalApprovalRules.some(
                    (rule) => JSON.stringify(rule) === JSON.stringify(deny),
                  ),
              ),
            ];
      return {
        authority: 'ok',
        globalApprovalRules: globalRules,
        approvalDefaults:
          confirmed === undefined
            ? defaults
            : leastPermissiveDefaults(defaults, confirmed.approvalDefaults),
      };
    },

    async updateGlobalApprovalRules(
      mutate: (existing: readonly ApprovalRule[]) => ApprovalRule[],
    ): Promise<ApprovalRule[]> {
      if (writePath === undefined) {
        throw new GlobalApprovalRulesWriteUnavailableError();
      }
      writePath.admitWrite();
      const state: {
        result: ApprovalRule[];
        previous?: DaemonStoredPreferences;
        tracked?: {
          readonly previousRules: ApprovalRule[];
          readonly previousDefaults: ApprovalDefaults;
          readonly settle: () => void;
        };
      } = { result: [] };
      try {
        // The same queue, generation stamping, last-good refresh and write
        // latch as `core.config.update`, so neither write can restore what the
        // other replaced.
        await writePath.repository.update(
          (latest) => {
            const { globalApprovalRules: previousRules, approvalDefaults } =
              extractApprovalFields(latest);
            const nextRules = normalizeApprovalRules(mutate(previousRules));
            state.result = nextRules;
            // Always saved, even unchanged, so a retry after an unknown
            // outcome makes the earlier write durable.
            state.previous = latest;
            let settle = (): void => undefined;
            const save = new Promise<void>((resolve) => {
              settle = resolve;
            });
            // Readers wait for this save, so they never serve a rule set the
            // write is replacing.
            void revisions.trackPreferencesAuthoritySave(save, {
              narrowsFileWrites: narrowsFileWriteRules(
                previousRules,
                nextRules,
              ),
            });
            state.tracked = {
              previousRules,
              previousDefaults: approvalDefaults,
              settle,
            };
            return { globalApprovalRules: nextRules };
          },
          (committed) => {
            // Electron's preferences client re-reads on this event, so it
            // stops enforcing a rule this write removed. No publisher id:
            // the desktop that asked must re-read too.
            if (state.previous !== undefined) {
              writePath.events.committed({
                previous: state.previous,
                next: committed,
              });
            }
          },
        );
      } catch (error) {
        const { tracked } = state;
        if (tracked !== undefined) {
          if (isStorageOutcomeUnknownError(error)) {
            revisions.markPreferencesAuthorityUnconfirmed({
              globalApprovalRules: tracked.previousRules,
              approvalDefaults: tracked.previousDefaults,
            });
          }
          tracked.settle();
        }
        throw error;
      }
      if (state.tracked !== undefined) {
        revisions.markPreferencesAuthorityConfirmed();
        revisions.markGlobalApprovalRulesChanged();
        state.tracked.settle();
      }
      return state.result;
    },
  };
}

/**
 * Helper for read-only callers that fail closed when preferences cannot be read.
 */
export function failClosedApprovalPreferencesSnapshot(): ApprovalPreferencesSnapshot {
  return {
    authority: 'unreadable',
    globalApprovalRules: [],
    approvalDefaults: createFailClosedApprovalDefaults(),
  };
}
