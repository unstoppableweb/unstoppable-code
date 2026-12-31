import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  SkillHostReplySchema,
  type SkillHostReply,
  type SkillHostRequest,
} from '@canopy/protocol/canopy-core';
import type { SharedSkillDetail } from '@canopy/desktop-shared/types/skills';
import * as sharedItems from '../canopy-cloud/shared-item-subscriptions';
import { getSkillDir } from './paths';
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
  ResponderRefusedError,
  classifySkillHostErrorReason,
  type SkillHostRefusalReason,
} from './skill-host-responder-protocol';
import { screenSkillText, type SkillTextScreen } from './skill-text-screen';

const MAX_IN_FLIGHT = 64;
const MAX_STORED_READS = 256;
const MAX_STORED_UNDOS = 256;

function onceUndo(undo: () => Promise<void>): () => Promise<void> {
  let run: Promise<void> | undefined;
  return () => (run ??= undo());
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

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
  readonly screenSkillText?: SkillTextScreen;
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
  const screen = deps.screenSkillText ?? screenSkillText;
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
        await screen(detail.rawSkill, signal);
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
        const undo = recorded ? onceUndo(recorded) : undefined;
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
          onValidated: () => {
            if (!undo) return;
            capMap(undos, MAX_STORED_UNDOS);
            undos.set(undoKey, undo);
          },
          onRefused: async () => {
            if (undos.get(undoKey) === undo) undos.delete(undoKey);
            if (undo) await undo().catch(() => undefined);
          },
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
        if (
          snapshot.scopedShare === true ||
          snapshot.sourceRemoteId !== undefined
        ) {
          throw new ResponderRefusedError('denied');
        }
        await screen(snapshot.rawSkill, signal);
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
        await screen(member.rawSkill, signal);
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
        if (isExpired()) {
          await onRefused?.();
          await respond(
            refusalOf(request, 'expired'),
            request.deadlineAtMs,
          ).catch(() => undefined);
          return;
        }
        onValidated?.();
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
