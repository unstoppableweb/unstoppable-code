import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCorePlanReadModule } from '@canopy/core-runtime/node/plans/daemon-plan-reads';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import type { PlanRecord } from '@canopy/protocol/canopy-core';
import {
  CHAT_TAB,
  TARGET,
  waitFor,
  withOpenTabs,
} from './scheduled-send-time-window-suite';

const EARLIER = 'earlier-plan';

function planStoreOf(
  dataRoot: string,
): (method: string, params: object) => Promise<unknown> {
  const { queries, instructions } = createCorePlanReadModule({
    dataRoot,
    writes: { admitKey: () => (): void => undefined },
  }).handlers;
  return async (method, params) => {
    const handler: unknown =
      Reflect.get(queries, method) ?? Reflect.get(instructions, method);
    if (typeof handler !== 'function') throw new Error(`No ${method}`);
    const answer: unknown = await Reflect.apply(handler, undefined, [
      params,
      {
        requestId: method,
        caller: { interfaceKind: 'desktop', grants: [] },
        metadata: { ...Object(Reflect.get(params, '_meta')) } as object,
        signal: new AbortController().signal,
      },
    ]);
    return answer;
  };
}

export function registerPlanPerSourceWindowSuite(): void {
  it.each([
    ['an open Codex plan', 'codex', 'pending', 'antigravity'],
    ['an approved Codex plan', 'codex', 'approved', 'antigravity'],
    ['an open Claude plan', 'claude', 'pending', 'codex'],
  ] as const)(
    'a window saves the next plan after %s as a plan of its own, and changes nothing in the earlier one (CAN-9911)',
    async (_earlier, source, reviewStatus, next) => {
      const { openPlanReviewPatch } =
        await import('../../../../../core-daemon/src/chat-plan-review');
      const dataRoot = await realpath(
        await mkdtemp(join(tmpdir(), 'plan-per-source-')),
      );
      const serve = planStoreOf(dataRoot);
      const saved = async (): Promise<PlanRecord[]> =>
        (
          (await serve('core.plan.list', { scope: TARGET })) as {
            plans: PlanRecord[];
          }
        ).plans;
      try {
        await serve('core.plan.create', {
          scope: TARGET,
          planId: EARLIER,
          source,
          content: '# The earlier plan',
          reviewStatus: 'pending',
          chatId: CHAT_TAB.id,
          initiationSource: 'user',
          ...(source === 'codex' && { proposalRequestId: 'earlier-review' }),
          _meta: { idempotencyKey: 'create' },
        });
        if (reviewStatus === 'approved')
          await serve('core.plan.update', {
            scope: TARGET,
            planId: EARLIER,
            reviewStatus,
            approvedAt: '2026-12-26T00:00:00.000Z',
            _meta: { idempotencyKey: 'approve' },
          });
        const before = await saved();
        expect(before).toMatchObject([
          { id: EARLIER, source, reviewStatus, title: 'The earlier plan' },
        ]);
        const planning: PersistedChatTab = {
          ...CHAT_TAB,
          planMode: true,
          trackedPlanId: EARLIER,
          trackedPlanSource: source,
          trackedPlanReviewStatus: reviewStatus,
          latestRevisionNumber: 1,
        };
        const patch = openPlanReviewPatch(planning, {
          requestId: 'next-review',
          source: next,
          reviewMode: 'proposal',
          content: { plan: '# The next plan', source: next },
        });
        const proposed = Object.fromEntries(
          Object.entries({ ...planning, ...patch }).filter(
            ([, value]) => value !== null,
          ),
        ) as unknown as PersistedChatTab;
        await withOpenTabs(
          [CHAT_TAB],
          () => Promise.resolve({ outcome: 'applied' }),
          async ({ sent, reread }) => {
            Reflect.set(globalThis.window, 'canopyCore', {
              invoke: async (request: { method: string; params: object }) => ({
                ok: true,
                value: await serve(request.method, request.params),
              }),
            });
            await reread(6, proposed);
            const link = (): unknown =>
              sent
                .map(({ command }) => command)
                .find(({ type }) => type === 'chat.patch_tab_settings');
            await waitFor(() => link() !== undefined);
            const after = await saved();
            expect(after.filter(({ id }) => id === EARLIER)).toEqual(before);
            const added = after.filter(({ id }) => id !== EARLIER);
            expect(added).toMatchObject([
              {
                source: next,
                content: '# The next plan',
                reviewStatus: 'pending',
              },
            ]);
            expect(link()).toMatchObject({
              patch: { trackedPlanId: added[0]?.id, trackedPlanSource: next },
            });
          },
        );
      } finally {
        await rm(dataRoot, { recursive: true, force: true, maxRetries: 5 });
      }
    },
    120_000,
  );
}
