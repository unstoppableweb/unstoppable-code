import {
  CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES,
  type CoreWorkEntryAutoDeleteArm,
} from '@canopy/protocol/canopy-core';
import {
  DEFAULT_WORK_ENTRY_AUTO_DELETE_TEARDOWN,
  DEFAULT_WORK_ENTRY_AUTO_DELETE_UNMERGED_BRANCH,
} from '@canopy/protocol/work-entry-auto-delete';
import { CanopyOperationError } from '../../runtime/errors';
import {
  AUTO_DELETE_MERGED_HEAD_PATTERN,
  formatAutoDeleteMergeKey,
  mergedHeadOf,
  parseAutoDeleteMergeKey,
} from './auto-delete-codecs';
import type { AutoDeleteCallEnd } from './auto-delete-fs';
import type { WorkEntryAutoDeleteStore } from './auto-delete-store';

export interface ArchiveOnMergeTarget {
  readonly workspaceId: string;
  readonly targetId: string;
  readonly savedReferences: readonly string[];
  readonly branchName: string;
  readonly createdAt: string;
  readonly singleRepo: boolean;
  readonly needsRepair: boolean;
  readonly checkoutPath: string;
}

export interface ArchiveOnMergePorts {
  readSetting(): Promise<boolean | null>;
  readTarget(
    workspaceId: string,
    worktreeId: string,
  ): Promise<ArchiveOnMergeTarget | null>;
  heldReason(target: ArchiveOnMergeTarget): Promise<string | undefined>;
  checkoutState(
    target: ArchiveOnMergeTarget,
    mergedHead: string,
  ): Promise<'match' | 'mismatch' | 'unknown'>;
  listTargets(workspaceId: string): Promise<
    | readonly {
        readonly targetId: string;
        readonly createdAt: string;
      }[]
    | null
  >;
  info(message: string): void;
  warn(message: string, error?: unknown): void;
}

export interface ArchiveOnMergeRequest {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly mergedHead: string;
  readonly mergedAt: string;
}

export interface ArchiveOnMergeResult {
  readonly armed: boolean;
  readonly targetId: string | null;
}

export interface ArchiveOnMergeArmer {
  arm(
    request: ArchiveOnMergeRequest,
    end?: AutoDeleteCallEnd,
    stands?: () => boolean,
  ): Promise<ArchiveOnMergeResult>;
}

const MAX_LOGGED_REFUSALS = 1_000;

function isHandledMergeLimit(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code ===
      CORE_WORK_ENTRY_AUTO_DELETE_ERROR_CODES.handledMergeLimit
  );
}

export function createArchiveOnMergeArmer(options: {
  readonly store: WorkEntryAutoDeleteStore;
  readonly ports: ArchiveOnMergePorts;
  readonly nowIso?: () => string;
}): ArchiveOnMergeArmer {
  const { store, ports } = options;
  const nowIso = options.nowIso ?? ((): string => new Date().toISOString());
  const loggedRefusals = new Map<string, string>();
  let tail: Promise<unknown> = Promise.resolve();

  const records = async (
    end: AutoDeleteCallEnd,
  ): Promise<{ since: string; handled: readonly string[] }> =>
    (await store.getArchiveOnMerge(end)) ??
    (await store.setArchiveOnMerge(nowIso(), [], end));

  const goneMerges = async (handled: readonly string[]): Promise<string[]> => {
    const live = new Map<string, ReadonlySet<string> | null>();
    const gone: string[] = [];
    for (const key of handled) {
      const parsed = parseAutoDeleteMergeKey(key);
      if (!parsed) continue;
      let targets = live.get(parsed.workspaceId);
      if (targets === undefined) {
        const rows = await ports.listTargets(parsed.workspaceId);
        targets =
          rows &&
          new Set(
            rows.map(({ targetId, createdAt }) => `${targetId}/${createdAt}`),
          );
        live.set(parsed.workspaceId, targets);
      }
      if (targets && !targets.has(`${parsed.targetId}/${parsed.createdAt}`))
        gone.push(key);
    }
    return gone;
  };

  const arm = async (
    request: ArchiveOnMergeRequest,
    end: AutoDeleteCallEnd,
    stands: () => boolean,
  ): Promise<ArchiveOnMergeResult> => {
    const { workspaceId, mergedHead } = request;
    const nothing: ArchiveOnMergeResult = { armed: false, targetId: null };
    const { since, handled } = await records(end);
    const target = await ports.readTarget(workspaceId, request.worktreeId);
    if (
      !target ||
      !(
        Date.parse(request.mergedAt) >=
        Math.max(Date.parse(since), Date.parse(target.createdAt))
      )
    )
      return nothing;
    const { targetId, createdAt } = target;
    const skipped: ArchiveOnMergeResult = { armed: false, targetId };
    const mergeKey = formatAutoDeleteMergeKey(
      workspaceId,
      targetId,
      createdAt,
      mergedHead,
    );
    if (handled.includes(mergeKey)) return skipped;

    const refuse = (reason: string, error?: unknown): ArchiveOnMergeResult => {
      if (loggedRefusals.get(mergeKey) !== reason) {
        if (loggedRefusals.size >= MAX_LOGGED_REFUSALS) loggedRefusals.clear();
        loggedRefusals.set(mergeKey, reason);
        const message = `Archive on merge skipped worktree ${targetId}: ${reason}`;
        if (error === undefined) ports.info(message);
        else ports.warn(message, error);
      }
      return skipped;
    };
    const record = async (
      next?: CoreWorkEntryAutoDeleteArm,
    ): Promise<ArchiveOnMergeResult> => {
      const dropHandled = await goneMerges(handled);
      if (!stands()) return skipped;
      try {
        const { armed } = await store.recordMergeAndArm(
          {
            workspaceId,
            targetId,
            mergeKey,
            since,
            dropHandled,
            ...(next && { arm: next }),
          },
          end,
        );
        loggedRefusals.delete(mergeKey);
        return { armed, targetId };
      } catch (error) {
        if (isHandledMergeLimit(error))
          return refuse('handled merge record limit reached', error);
        throw error;
      }
    };

    let setting: boolean | null;
    try {
      setting = await ports.readSetting();
    } catch (error) {
      return refuse('setting unreadable', error);
    }
    if (setting === null) return refuse('setting unreadable');
    if (!setting) return record();
    const current = (await store.list({ workspaceId }, end)).arms.find(
      (row) => row.targetId === targetId,
    );
    if (current) {
      const head = mergedHeadOf(current);
      if (head === undefined || head === mergedHead) return record();
    }

    if (target.needsRepair)
      return refuse('the worktree needs repair or is still being prepared');
    const held = await ports.heldReason(target);
    if (held !== undefined) return refuse(held);
    if (!target.singleRepo) return refuse('not single-repo');
    switch (await ports.checkoutState(target, mergedHead)) {
      case 'mismatch':
        return refuse('checkout not clean at the merged head');
      case 'unknown':
        return refuse('Git could not read the checkout');
      case 'match':
        return record({
          targetId,
          targetKind: 'worktree',
          mode: 'delete',
          teardown: DEFAULT_WORK_ENTRY_AUTO_DELETE_TEARDOWN,
          unmergedLocalBranchDelete:
            DEFAULT_WORK_ENTRY_AUTO_DELETE_UNMERGED_BRANCH,
          state: 'armed',
          armedAt: nowIso(),
          identity: {
            createdAt,
            branchName: target.branchName,
            uuid: targetId,
          },
          mergedHead,
        });
    }
  };

  return {
    arm: (request, end = {}, stands = (): boolean => true) => {
      if (
        !AUTO_DELETE_MERGED_HEAD_PATTERN.test(request.mergedHead) ||
        Number.isNaN(Date.parse(request.mergedAt))
      )
        return Promise.resolve({ armed: false, targetId: null });
      const next = tail.then(() => arm(request, end, stands));
      tail = next.catch(() => undefined);
      return next;
    },
  };
}
