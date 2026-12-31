import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getAppErrorDefinition } from '@canopy/protocol/app-errors';
import {
  SkillHostReplySchema,
  skillHostFailureCode,
  type SkillHostReply,
  type SkillHostRequest,
} from '@canopy/protocol/canopy-core';
import type { SharedSkillDetail } from '@canopy/desktop-shared/types/skills';
import { screenSharedSkillBytes } from '@canopy/ui-shared/lib/skill-byte-screen';
import * as sharedItems from '../canopy-cloud/shared-item-subscriptions';
import * as installFailures from '../lib/install-failure-reporting';
import { getSkillDir } from './paths';
import * as risk from './risk';
import { runSkillMutation } from './skill-mutations';
import * as installContext from './skill-install-context';
import { handleSkillHostContextRequest } from './skill-host-responder-context';
import {
  PackagePublishGateClosedError,
  PackagePublishRefusedError,
  approvePackagePublish,
} from './skill-package-publish-gates';
import {
  capMap,
  handleSkillHostOriginRequest,
  hasPrototypeKey,
} from './skill-host-responder-origin';
import {
  PROTOTYPE_KEYS,
  ResponderRefusedError,
  classifySkillHostErrorReason,
  type SkillHostRefusalReason,
} from './skill-host-responder-protocol';

/*
 * CAN-9911: Electron main's responder for `core.catalog.skillHost.requests` ->
 * `core.catalog.skillHost.respond`. Runs over main's pinned proven owner
 * connection. Dispatches only the closed wire methods: context, uninstall and
 * receipt methods go to `skill-host-responder-context.ts`, origin-copy methods
 * to `skill-host-responder-origin.ts`, and the shared/public/risk/failure
 * methods are served here. Shared skill bytes are screened with
 * `screenSharedSkillBytes` before any text crosses, scoped shares are refused
 * on the public path, non-integer socketAlerts are coerced, prototype keys
 * are rejected, in-flight work and stored read/undo maps are bounded, and
 * deadlines are enforced both before execution and after schema validation
 * so late bytes never leave Electron main.
 */

const MAX_IN_FLIGHT = 64;
const MAX_STORED_READS = 256;
const MAX_STORED_UNDOS = 256;

function screenBytesOrThrow(rawSkill: string): void {
  let verdict: ReturnType<typeof screenSharedSkillBytes>;
  try {
    verdict = screenSharedSkillBytes(rawSkill);
  } catch {
    throw new ResponderRefusedError('denied');
  }
  if (!verdict.ok) {
    throw new ResponderRefusedError('denied');
  }
}

function onceUndo(undo: () => Promise<void>): () => Promise<void> {
  let run: Promise<void> | undefined;
  return () => (run ??= undo());
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Whether `<source>/<name>`'s SKILL.md is on disk with `expected` content. */
async function installedSkillMatches(
  localId: string,
  expected: string,
): Promise<boolean> {
  const cut = localId.lastIndexOf('/');
  if (cut <= 0) return false;
  try {
    const bytes = await readFile(
      join(
        getSkillDir(localId.slice(0, cut), localId.slice(cut + 1)),
        'SKILL.md',
      ),
    );
    return createHash('sha256').update(bytes).digest('hex') === expected;
  } catch {
    return false;
  }
}

export interface SkillHostResponderDeps {
  readonly now?: () => number;
  readonly getSharedSkill?: (skillId: string) => Promise<SharedSkillDetail>;
  readonly getPublicSkillShareSnapshot?: (externalId: string) => Promise<{
    readonly name: string;
    readonly contentHash: string;
    readonly rawSkill: string;
    readonly scopedShare?: boolean;
    readonly sourceRemoteId?: string;
  }>;
  readonly getPublicCollectionShareSnapshot?: (
    externalId: string,
    signal?: AbortSignal,
  ) => Promise<{
    readonly contentHash: string;
    readonly scopedShare?: boolean;
    readonly customSkills: ReadonlyArray<{
      readonly id: string;
      readonly name: string;
      readonly contentHash: string;
      readonly rawSkill: string;
    }>;
  }>;
}

export interface SkillHostResponder {
  handle(
    request: SkillHostRequest,
    respond: (reply: SkillHostReply, deadlineAtMs: number) => Promise<void>,
  ): Promise<void>;
  stop(): void;
}

export function createSkillHostResponder(
  deps: SkillHostResponderDeps = {},
): SkillHostResponder {
  const now = deps.now ?? Date.now;
  const reads = new Map<string, SharedSkillDetail>();
  const undos = new Map<string, () => Promise<void>>();
  const inFlight = new Set<AbortController>();
  let stopped = false;

  const keyOf = (parentId: number, requestId: number): string =>
    `${String(parentId)}:${String(requestId)}`;

  const refusalOf = (
    request: SkillHostRequest,
    reason: SkillHostRefusalReason,
  ): SkillHostReply => ({
    parentId: request.parentId,
    requestId: request.requestId,
    method: request.method,
    ok: false,
    reason,
  });

  async function runMethod(
    request: SkillHostRequest,
    signal: AbortSignal,
    isExpired: () => boolean,
  ): Promise<{
    readonly reply: SkillHostReply;
    readonly onValidated?: () => void;
    readonly onRefused?: () => Promise<void>;
    readonly onSendFailed?: () => void;
  }> {
    const head = {
      parentId: request.parentId,
      requestId: request.requestId,
      ok: true as const,
    };

    const delegated =
      (await handleSkillHostContextRequest(request, signal, isExpired)) ??
      (await handleSkillHostOriginRequest(request, signal, isExpired));
    if (delegated) return { reply: delegated };

    switch (request.method) {
      case 'fetchRiskAssessment': {
        const rawRisks = await risk.fetchRiskAssessment(request.params.source, [
          ...request.params.skillNames,
        ]);
        const risks: Record<
          string,
          {
            level: 'safe' | 'low' | 'medium' | 'high' | 'critical' | 'unknown';
            socketAlerts: number | null;
          }
        > = {};
        for (const [name, entry] of Object.entries(rawRisks)) {
          if (PROTOTYPE_KEYS.has(name) || !entry) continue;
          const rawAlerts = entry.socketAlerts;
          const socketAlerts =
            typeof rawAlerts === 'number' &&
            Number.isSafeInteger(rawAlerts) &&
            rawAlerts >= 0
              ? rawAlerts
              : null;
          risks[name] = { level: entry.level, socketAlerts };
        }
        return {
          reply: {
            ...head,
            method: 'fetchRiskAssessment',
            result: { risks },
          },
        };
      }

      case 'reportInstallFailure': {
        const failure = new Error(request.params.code);
        const reported = installFailures.reportInstallFailure(
          failure,
          request.params.source,
        );
        const appError = reported.appError;
        if (!appError) {
          return {
            reply: {
              ...head,
              method: 'reportInstallFailure',
              result: {},
            },
          };
        }
        const code = skillHostFailureCode(appError.code);
        const waits = getAppErrorDefinition(code).recovery === 'wait';
        return {
          reply: {
            ...head,
            method: 'reportInstallFailure',
            result: {
              appError: {
                code,
                referenceId: appError.referenceId,
                occurredAt: appError.occurredAt,
                ...(waits && appError.retryAt !== undefined
                  ? { retryAt: appError.retryAt }
                  : {}),
              },
            },
          },
        };
      }

      case 'recordSharedItemInstall.shared':
        sharedItems.recordSharedItemInstall({
          kind: 'skill',
          sourceKind: 'shared',
          remoteId: request.params.remoteId,
          contentHash: request.params.contentHash,
          localId: request.params.localId,
        });
        return {
          reply: {
            ...head,
            method: 'recordSharedItemInstall.shared',
            result: {},
          },
        };

      case 'recordSharedItemInstall.public':
        sharedItems.recordSharedItemInstall({
          kind: 'skill',
          sourceKind: 'public',
          remoteId: request.params.remoteId,
          contentHash: request.params.contentHash,
          localId: request.params.localId,
        });
        return {
          reply: {
            ...head,
            method: 'recordSharedItemInstall.public',
            result: {},
          },
        };

      case 'getSharedSkill': {
        const load =
          deps.getSharedSkill ??
          (async (skillId: string): Promise<SharedSkillDetail> =>
            (await import('./canopy-server-client')).getSharedSkill(skillId));
        const detail = await load(request.params.skillId);
        screenBytesOrThrow(detail.rawSkill);
        const readKey = keyOf(request.parentId, request.requestId);
        return {
          reply: {
            ...head,
            method: 'getSharedSkill',
            result: {
              id: detail.id,
              name: detail.name,
              contentHash: detail.contentHash,
              rawSkill: detail.rawSkill,
              ...(detail.package?.digest !== undefined
                ? { packageDigest: detail.package.digest }
                : {}),
            },
          },
          onValidated: () => {
            capMap(reads, MAX_STORED_READS);
            reads.set(readKey, detail);
          },
        };
      }

      case 'recordSharedSkillInstall': {
        const readKey = keyOf(request.parentId, request.params.readId);
        const detail = reads.get(readKey);
        if (!detail || detail.id !== request.params.remoteId) {
          throw new ResponderRefusedError('invalid');
        }
        if (isExpired() || signal.aborted)
          throw new ResponderRefusedError('expired');
        const recorded = await installContext.recordSharedSkillInstall(
          detail,
          request.params.localId,
          request.params.localContentHash,
          request.params.contextSnapshot !== undefined
            ? JSON.stringify(request.params.contextSnapshot)
            : undefined,
          request.params.role,
        );
        // Runs at most once, whoever asks first (the daemon's undo, a
        // refusal here, or the reconcile below).
        const undo = recorded ? onceUndo(recorded) : undefined;
        // Committed after the daemon gave up on this callback: it never
        // gets the undo handle, so the late receipt is undone here.
        if (isExpired() || signal.aborted) {
          if (undo) await undo().catch(() => undefined);
          throw new ResponderRefusedError('expired');
        }
        const undoKey = keyOf(request.parentId, request.requestId);
        const { localId, localContentHash } = request.params;
        return {
          reply: {
            ...head,
            method: 'recordSharedSkillInstall',
            result: { recorded: undo !== undefined },
          },
          // Kept only for a reply that leaves; a refused one is undone.
          onValidated: () => {
            if (!undo) return;
            capMap(undos, MAX_STORED_UNDOS);
            undos.set(undoKey, undo);
          },
          onRefused: async () => {
            if (undos.get(undoKey) === undo) undos.delete(undoKey);
            if (undo) await undo().catch(() => undefined);
          },
          // The reply may have reached the daemon even though its ack did
          // not come back: the undo stays available to the daemon, and once
          // main's current write turn settles the receipt is kept only if
          // the skill is on disk with the content it was recorded for.
          onSendFailed: () => {
            if (!undo) return;
            void runSkillMutation(async () => {
              if (undos.get(undoKey) !== undo) return;
              const expected = localContentHash ?? sha256Hex(detail.rawSkill);
              if (await installedSkillMatches(localId, expected)) return;
              undos.delete(undoKey);
              await undo();
            }).catch(() => undefined);
          },
        };
      }

      case 'undoSharedSkillInstall': {
        const undoKey = keyOf(request.parentId, request.params.recordId);
        const undo = undos.get(undoKey);
        undos.delete(undoKey);
        if (undo) await undo();
        return {
          reply: {
            ...head,
            method: 'undoSharedSkillInstall',
            result: {},
          },
        };
      }

      case 'approvePackagePublish': {
        // The install's gate records receipts and rechecks the share; an
        // unknown, used or closed gate refuses, so the daemon publishes
        // nothing (CAN-9911).
        if (isExpired() || signal.aborted)
          throw new ResponderRefusedError('expired');
        try {
          await approvePackagePublish(
            request.params.gateId,
            request.params.folders,
          );
        } catch (error) {
          if (error instanceof PackagePublishGateClosedError)
            throw new ResponderRefusedError('changed');
          // A share conflict and a hosted outage stay distinct outcomes.
          if (error instanceof PackagePublishRefusedError)
            throw new ResponderRefusedError(error.reason);
          throw error;
        }
        return {
          reply: { ...head, method: 'approvePackagePublish', result: {} },
        };
      }

      case 'getPublicSkillShareSnapshot': {
        const load =
          deps.getPublicSkillShareSnapshot ??
          (async (
            externalId: string,
          ): Promise<{
            readonly name: string;
            readonly contentHash: string;
            readonly rawSkill: string;
            readonly scopedShare?: boolean;
            readonly sourceRemoteId?: string;
          }> =>
            (
              await import('../canopy-cloud/public-share-client')
            ).getPublicSkillShareSnapshot(externalId));
        const snapshot = await load(request.params.externalId);
        // Never allow a scoped share fallback to cross the public path.
        if (
          snapshot.scopedShare === true ||
          snapshot.sourceRemoteId !== undefined
        ) {
          throw new ResponderRefusedError('denied');
        }
        screenBytesOrThrow(snapshot.rawSkill);
        return {
          reply: {
            ...head,
            method: 'getPublicSkillShareSnapshot',
            result: {
              name: snapshot.name,
              contentHash: snapshot.contentHash,
              rawSkill: snapshot.rawSkill,
            },
          },
        };
      }

      case 'getPublicCollectionShareSnapshot': {
        const load =
          deps.getPublicCollectionShareSnapshot ??
          (async (
            externalId: string,
            abortSignal?: AbortSignal,
          ): Promise<{
            readonly contentHash: string;
            readonly scopedShare?: boolean;
            readonly customSkills: ReadonlyArray<{
              readonly id: string;
              readonly name: string;
              readonly contentHash: string;
              readonly rawSkill: string;
            }>;
          }> =>
            (
              await import('../canopy-cloud/public-share-client')
            ).getPublicCollectionShareSnapshot(externalId, abortSignal));
        const collection = await load(request.params.externalId, signal);
        if ('scopedShare' in collection && collection.scopedShare === true) {
          throw new ResponderRefusedError('denied');
        }
        const member = collection.customSkills.find(
          (skill) => skill.id === request.params.skillId,
        );
        if (!member) {
          throw new ResponderRefusedError('denied');
        }
        screenBytesOrThrow(member.rawSkill);
        return {
          reply: {
            ...head,
            method: 'getPublicCollectionShareSnapshot',
            result: {
              contentHash: collection.contentHash,
              customSkills: [
                {
                  id: member.id,
                  name: member.name,
                  contentHash: member.contentHash,
                  rawSkill: member.rawSkill,
                },
              ],
            },
          },
        };
      }
      default:
        // Every method the context and origin handlers serve returned above.
        throw new ResponderRefusedError('invalid');
    }
  }

  return {
    async handle(request, respond) {
      if (stopped || inFlight.size >= MAX_IN_FLIGHT) {
        await respond(
          refusalOf(request, 'unavailable'),
          request.deadlineAtMs,
        ).catch(() => undefined);
        return;
      }
      if (hasPrototypeKey(request.params)) {
        await respond(
          refusalOf(request, 'invalid'),
          request.deadlineAtMs,
        ).catch(() => undefined);
        return;
      }
      const isExpired = (): boolean => now() >= request.deadlineAtMs;
      if (isExpired()) {
        await respond(
          refusalOf(request, 'expired'),
          request.deadlineAtMs,
        ).catch(() => undefined);
        return;
      }
      const controller = new AbortController();
      inFlight.add(controller);
      const remainingMs = Math.max(0, request.deadlineAtMs - now());
      const timer = setTimeout(() => controller.abort('deadline'), remainingMs);
      timer.unref?.();
      try {
        const { reply, onValidated, onRefused, onSendFailed } = await runMethod(
          request,
          controller.signal,
          isExpired,
        );
        if (stopped) {
          await onRefused?.();
          return;
        }
        if (hasPrototypeKey(reply)) {
          await onRefused?.();
          await respond(
            refusalOf(request, 'invalid'),
            request.deadlineAtMs,
          ).catch(() => undefined);
          return;
        }
        const validated = SkillHostReplySchema.safeParse(reply);
        if (!validated.success) {
          await onRefused?.();
          await respond(
            refusalOf(request, 'invalid'),
            request.deadlineAtMs,
          ).catch(() => undefined);
          return;
        }
        // Recheck deadline AFTER schema validation and BEFORE retaining reads.
        if (isExpired()) {
          await onRefused?.();
          await respond(
            refusalOf(request, 'expired'),
            request.deadlineAtMs,
          ).catch(() => undefined);
          return;
        }
        onValidated?.();
        // A reply the daemon never accepted (lost, or refused as late) leaves
        // it without the undo handle: undo the receipt here instead.
        await respond(validated.data, request.deadlineAtMs).catch(async () => {
          if (onSendFailed) onSendFailed();
          else await onRefused?.();
        });
      } catch (error) {
        if (stopped) return;
        const reason = classifySkillHostErrorReason(error, isExpired());
        await respond(refusalOf(request, reason), request.deadlineAtMs).catch(
          () => undefined,
        );
      } finally {
        clearTimeout(timer);
        inFlight.delete(controller);
      }
    },

    stop() {
      stopped = true;
      for (const controller of inFlight) controller.abort('stopped');
      inFlight.clear();
      reads.clear();
      undos.clear();
    },
  };
}
