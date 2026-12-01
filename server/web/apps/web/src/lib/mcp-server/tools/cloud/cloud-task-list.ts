import { z } from 'zod';
import { selectTaskActiveChats } from '@canopy/protocol/portable-tasks';
import { prisma } from '@/lib/prisma';
import type { ManagedHostRoute } from '../../host-tool';
import type {
  HostTaskListInput,
  HostTaskListItem,
  HostTaskListResult,
} from '../../host-wire/task-chat';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import { toolError, toolSuccessResult } from '../../tool-errors';
import {
  derivedCloudProjectOrganizationId,
  resolveCloudProject,
  resolveCloudOrganization,
  selectedCloudProjectIds,
} from './common';
import { resolveCloudTask, mintCloudWorkEntryTaskIds } from './task-identities';
import { managedTaskSetup, readManagedTask } from './task-read';
import { readCloudTaskCreationOrigin } from './turn-provenance';
const position = z.object({ createdAt: z.iso.datetime(), localId: z.uuid() });
/** How many tasks one call reads while filling a filtered page. */
const MAX_SCANNED_CANDIDATES = 200;
/** Candidate rows fetched per query, whatever the page limit. */
const SCAN_BATCH_SIZE = 50;
/** Candidate tasks read at once. */
const CANDIDATE_READ_CONCURRENCY = 4;
/** Time a filtered scan may spend before it returns what it has. */
const SCAN_TIME_BUDGET_MS = 10_000;
type Candidate = {
  kind: 'worktree' | 'work_entry';
  localId: string;
  projectId: string;
  createdAt: Date;
};
export const managedTaskListRoute: ManagedHostRoute<
  HostTaskListInput,
  HostTaskListResult
> = {
  managed: async (input, context) => {
    try {
      if (input.organizationId !== undefined) {
        const org = await resolveCloudOrganization(
          context,
          input.organizationId,
        );
        if (!org.ok) return org;
      }
      if (input.projectId !== undefined) {
        const organizationId =
          input.organizationId ??
          (await derivedCloudProjectOrganizationId(context, input.projectId));
        if (organizationId === null)
          return {
            ok: false,
            error: toolError('not_found', 'This project was not found.'),
          };
        const project = await resolveCloudProject(context, {
          projectId: input.projectId,
          organizationId,
        });
        if (!project.ok) return project;
      }
      const selected = selectedCloudProjectIds(context);
      const binding = {
        host: input.host,
        organizationId: input.organizationId ?? null,
        projectId: input.projectId ?? null,
        group: input.group,
        setup: input.setup,
        lifecycle: input.lifecycle ?? 'active',
        origin: input.origin ?? 'all',
        // Added only when set, so cursors issued without it stay valid.
        ...(input.activity === undefined
          ? {}
          : { activity: [...input.activity].sort() }),
      };
      const parsed =
        input.cursor === undefined
          ? null
          : position.safeParse(
              await readToolCursor(context, {
                toolName: 'task_list',
                cursor: input.cursor,
                binding,
              }),
            );
      if (parsed !== null && !parsed.success)
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'This cursor is invalid or has expired.',
          ),
        };
      const db = context.db ?? prisma;
      const workspace = {
        archivedAt: null,
        purgedAt: null,
        account: { userId: context.user.id },
        ...(input.projectId === undefined
          ? selected === null
            ? {}
            : { externalId: { in: [...selected] } }
          : { externalId: input.projectId }),
      };
      const retained =
        input.lifecycle === 'archived'
          ? { archivedAt: { not: null }, expiresAt: null }
          : { archivedAt: null };
      const loadCandidates = async (
        after: z.infer<typeof position> | null,
        take: number,
      ): Promise<Candidate[]> => {
        const paging =
          after === null
            ? {}
            : {
                OR: [
                  { createdAt: { lt: new Date(after.createdAt) } },
                  {
                    createdAt: new Date(after.createdAt),
                    externalId: { lt: after.localId },
                  },
                ],
              };
        const [trees, entries] = await Promise.all([
          db.cloudWorktree.findMany({
            where: {
              ...retained,
              ...paging,
              purgedAt: null,
              cloudWorkspace: { ...workspace, executionKind: 'REPOSITORY' },
            },
            select: {
              externalId: true,
              createdAt: true,
              cloudWorkspace: { select: { externalId: true } },
            },
            orderBy: [{ createdAt: 'desc' }, { externalId: 'desc' }],
            take,
          }),
          db.cloudChat.findMany({
            where: {
              ...retained,
              ...paging,
              purgedAt: null,
              provisioningState: 'READY',
              delegationClaimedAt: null,
              taskChatExternalId: null,
              workspace: { ...workspace, executionKind: 'COWORK' },
            },
            select: {
              externalId: true,
              createdAt: true,
              workspace: { select: { externalId: true } },
            },
            orderBy: [{ createdAt: 'desc' }, { externalId: 'desc' }],
            take,
          }),
        ]);
        const merged: Candidate[] = [
          ...trees.map((row) => ({
            kind: 'worktree' as const,
            localId: row.externalId,
            projectId: row.cloudWorkspace.externalId,
            createdAt: row.createdAt,
          })),
          ...entries.map((row) => ({
            kind: 'work_entry' as const,
            localId: row.externalId,
            projectId: row.workspace.externalId,
            createdAt: row.createdAt,
          })),
        ];
        return merged.sort(
          (left, right) =>
            right.createdAt.getTime() - left.createdAt.getTime() ||
            right.localId.localeCompare(left.localId),
        );
      };
      const matchingTask = async (
        candidate: Candidate,
      ): Promise<HostTaskListItem | null> => {
        const org = await derivedCloudProjectOrganizationId(
          context,
          candidate.projectId,
        );
        if (
          org === null ||
          (input.organizationId !== undefined && org !== input.organizationId)
        )
          return null;
        const taskId =
          candidate.kind === 'worktree'
            ? candidate.localId
            : (
                await mintCloudWorkEntryTaskIds(context, [candidate.localId])
              ).get(candidate.localId);
        if (taskId === undefined) return null;
        const target = await resolveCloudTask(
          context,
          { taskId, organizationId: org },
          { includeArchived: true },
        );
        if (!target.ok) return null;
        if (input.origin === 'this_connection') {
          const ownerId =
            target.task.kind === 'worktree'
              ? target.task.row.rootChatExternalId
              : target.task.row.ownerChat.externalId;
          const origin = (
            await readCloudTaskCreationOrigin([ownerId], context)
          ).get(ownerId);
          if (origin?.connectionId !== context.connection.externalId)
            return null;
        }
        // The setup filter needs only the row, so it runs before the read.
        if (
          input.setup !== undefined &&
          managedTaskSetup(target) !== input.setup
        )
          return null;
        const { task, chats } = await readManagedTask(context, target);
        if (
          input.group !== undefined &&
          (task.group?.name ?? null) !== input.group
        )
          return null;
        if (
          input.activity !== undefined &&
          !input.activity.includes(task.activity.status)
        )
          return null;
        return { ...task, activeChats: selectTaskActiveChats(chats) };
      };

      // Filters apply before paging: keep scanning until the page is full,
      // the tasks run out, or the scan bound is reached. A bounded page can
      // hold fewer than `limit` rows while nextCursor is still set.
      const items: HostTaskListItem[] = [];
      const positions = new Map<string, Candidate>();
      let after = parsed?.success ? parsed.data : null;
      let last: Candidate | undefined;
      let more = false;
      let scannedCount = 0;
      const scanDeadline = Date.now() + SCAN_TIME_BUDGET_MS;
      let outOfTime = false;
      while (items.length < input.limit && !outOfTime) {
        // Past the budget, stop before loading another batch.
        if (scannedCount > 0 && Date.now() >= scanDeadline) {
          more = true;
          break;
        }
        const batchSize = Math.min(
          SCAN_BATCH_SIZE,
          MAX_SCANNED_CANDIDATES - scannedCount,
        );
        const candidates = await loadCandidates(after, batchSize + 1);
        const scanned = candidates.slice(0, batchSize);
        more = candidates.length > scanned.length;
        let filled = false;
        for (
          let start = 0, chunk: Candidate[] = [];
          start < scanned.length && !filled;
          start += chunk.length
        ) {
          // Past the budget, stop at a chunk boundary; the cursor resumes
          // after the last task read.
          if (scannedCount > 0 && Date.now() >= scanDeadline) {
            more ||= start < scanned.length;
            outOfTime = true;
            break;
          }
          // Read a few candidates at once, no more than the page has room
          // for, then take them in order; reads past the row that fills the
          // page are dropped and redone later.
          chunk = scanned.slice(
            start,
            start +
              Math.min(CANDIDATE_READ_CONCURRENCY, input.limit - items.length),
          );
          const tasks = await Promise.all(chunk.map(matchingTask));
          for (const [offset, task] of tasks.entries()) {
            const candidate = chunk[offset];
            if (candidate === undefined) continue;
            last = candidate;
            scannedCount += 1;
            if (task !== null) {
              items.push(task);
              positions.set(task.taskId, candidate);
            }
            if (items.length >= input.limit) {
              more ||= start + offset < scanned.length - 1;
              filled = true;
              break;
            }
          }
        }
        if (filled || outOfTime || !more || last === undefined) break;
        if (scannedCount >= MAX_SCANNED_CANDIDATES) break;
        after = {
          createdAt: last.createdAt.toISOString(),
          localId: last.localId,
        };
      }
      let cropped = false;
      while (
        items.length > 1 &&
        toolSuccessResult(
          {
            host: 'linux-managed',
            items,
            nextCursor: '00000000-0000-4000-8000-000000000000',
          },
          'Loaded tasks.',
        ).isError
      ) {
        items.pop();
        cropped = true;
      }
      const resume = cropped ? positions.get(items.at(-1)?.taskId ?? '') : last;
      const nextCursor =
        (cropped || more) && resume !== undefined
          ? await createToolCursor(context, {
              toolName: 'task_list',
              binding,
              payload: {
                createdAt: resume.createdAt.toISOString(),
                localId: resume.localId,
              },
            })
          : null;
      return {
        ok: true,
        output: { host: 'linux-managed', items, nextCursor },
        text: `Loaded ${items.length} tasks.`,
      };
    } catch {
      return {
        ok: false,
        error: toolError('unavailable', 'Tasks could not be loaded.'),
      };
    }
  },
};
