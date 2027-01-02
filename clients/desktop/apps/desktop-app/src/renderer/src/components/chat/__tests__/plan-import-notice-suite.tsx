import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import type {
  DetectedPlanEntry,
  ImportTrackedPlanRequest,
  TrackedPlanData,
} from '@canopy/desktop-shared/types';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { ImportPlanModalHost } from '@/components/activity/ImportPlanModal';
import { PlanDetectionBanner } from '@/components/chat/PlanDetectionBanner';
import {
  chatFailurePlace,
  resetActionFailures,
  useActionFailureStore,
} from '@/stores/actionFailureStore';
import { useActivityStore } from '@/stores/activityStore';
import { getWorktreeCacheKey, useFileListStore } from '@/stores/fileListStore';

const SCOPE = {
  projectId: 'project-9908',
  worktreeId: '00000000-0000-4000-8000-000000009908',
};
const CHAT = 'chat-9908';
const KEY = `${SCOPE.projectId}/${SCOPE.worktreeId}`;
const AT = '2026-12-25T00:00:00.000Z';
const FOUND: DetectedPlanEntry = {
  id: 'found-1',
  sourceRepoId: 'repo-1',
  sourceFilePath: 'docs/PLAN.md',
  status: 'detected',
  bannerSeen: false,
  detectedInChatId: CHAT,
  detectedAt: AT,
};
const PLAN: TrackedPlanData = {
  ...SCOPE,
  id: 'plan-1',
  source: 'imported',
  title: 'Ship it',
  content: '# Ship it',
  reviewStatus: 'pending',
  createdAt: AT,
  updatedAt: AT,
  latestRevisionNumber: 1,
  revisions: [],
  linkedExecutionIds: [],
  sourceRepoId: FOUND.sourceRepoId,
  sourceFilePath: FOUND.sourceFilePath,
};
const NOTICE = {
  place: chatFailurePlace({ ...SCOPE, chatId: CHAT }),
  message:
    'The plan was saved, but this chat may not know about it. Mention the plan in your next message.',
};

export function registerPlanImportNoticeSuite(): void {
  describe('an imported plan that its chat was not told about (CAN-9908)', () => {
    const before = useActivityStore.getState();
    let root: Root;
    let container: HTMLDivElement;
    let api: PropertyDescriptor | undefined;
    let answer: object;
    let requests: ImportTrackedPlanRequest[];
    let raised: Map<number, { place: string; message: string }>;
    let unsubscribe: () => void;

    const show = async (element: JSX.Element): Promise<void> => {
      await act(async () => {
        root.render(
          <CanopyClientProvider client={ipcCanopyClient}>
            {element}
          </CanopyClientProvider>,
        );
        await Promise.resolve();
      });
    };
    const press = async (testId: string): Promise<void> => {
      const button = document.querySelector<HTMLElement>(
        `[data-testid="${testId}"]`,
      );
      if (!button) throw new Error(`Expected ${testId}`);
      await act(async () => {
        button.click();
        for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
      });
    };
    const notices = (): { place: string; message: string }[] =>
      [...raised.values()].filter(({ message }) =>
        /import|plan was saved/.test(message),
      );

    beforeEach(() => {
      api = Object.getOwnPropertyDescriptor(window, 'api');
      requests = [];
      const importPlan = (
        request: ImportTrackedPlanRequest,
      ): Promise<unknown> => {
        requests.push(request);
        return Promise.resolve(answer);
      };
      const bridge = (path = ''): object =>
        new Proxy(() => undefined, {
          get: (_target, key): unknown => {
            if (key === 'then') return undefined;
            const next = `${path}.${String(key)}`;
            return next === '.activity.plans.import'
              ? importPlan
              : bridge(next);
          },
          apply: (): unknown =>
            /\.(on[A-Z]|subscribe)[^.]*$/.test(path)
              ? (): void => undefined
              : new Promise(() => undefined),
        });
      Object.defineProperty(window, 'api', {
        configurable: true,
        value: bridge(),
      });
      useActivityStore.setState({
        detectedPlans: { [KEY]: [FOUND] },
        trackedPlans: { [KEY]: [] },
        trackedPlanInventoryLoaded: { [KEY]: true },
        importModalRequest: null,
        ensureDetectedPlans: () => Promise.resolve(),
        loadDetectedPlans: () => Promise.resolve(),
        loadTrackedPlans: () => Promise.resolve(),
        updateDetectedPlan: () => Promise.resolve(),
      });
      useFileListStore.setState({
        indexCache: {
          [getWorktreeCacheKey(SCOPE.projectId, SCOPE.worktreeId)]: {
            data: { repos: [] },
            fetchedAt: Date.now(),
          },
        },
      });
      resetActionFailures();
      raised = new Map();
      unsubscribe = useActionFailureStore.subscribe(({ failures }) => {
        for (const { seq, place, message } of Object.values(failures))
          raised.set(seq, { place, message });
      });
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
    });

    afterEach(() => {
      unsubscribe();
      act(() => root.unmount());
      container.remove();
      if (api) Object.defineProperty(window, 'api', api);
      else Reflect.deleteProperty(window, 'api');
      useActivityStore.setState(before, true);
      resetActionFailures();
    });

    const WAYS: Record<string, () => Promise<void>> = {
      'the chat notice': async () => {
        await show(<PlanDetectionBanner {...SCOPE} chatId={CHAT} />);
        await press('plan-detection-banner-import');
        expect(requests).toEqual([
          {
            ...SCOPE,
            filePath: FOUND.sourceFilePath,
            repoId: FOUND.sourceRepoId,
            originChatId: CHAT,
          },
        ]);
      },
      'the chat notice, for a plan tracked already': async () => {
        useActivityStore.setState({
          trackedPlanInventoryLoaded: {},
          loadTrackedPlans: () => {
            useActivityStore.setState({ trackedPlans: { [KEY]: [PLAN] } });
            return Promise.resolve();
          },
        });
        await show(<PlanDetectionBanner {...SCOPE} chatId={CHAT} />);
        await press('plan-detection-banner-import');
        expect(requests).toEqual([
          { ...SCOPE, alreadyTrackedPlanId: PLAN.id, originChatId: CHAT },
        ]);
      },
      'the import dialog': async () => {
        useActivityStore
          .getState()
          .openImportModal({ ...SCOPE, originChatId: CHAT });
        await show(<ImportPlanModalHost />);
        await press('import-plan-primary');
        expect(requests).toEqual([
          {
            ...SCOPE,
            filePath: FOUND.sourceFilePath,
            repoId: FOUND.sourceRepoId,
            originChatId: CHAT,
          },
        ]);
        expect(useActivityStore.getState().importModalRequest).toBeNull();
      },
    };

    it.each(Object.keys(WAYS))(
      '%s says once, on that chat, that the plan was saved',
      async (way) => {
        answer = {
          plan: PLAN,
          trackedPlanFilePath: '',
          originChatNotTold: true,
        };
        await WAYS[way]?.();
        expect(notices()).toEqual([NOTICE]);
      },
    );

    it.each(Object.keys(WAYS))(
      '%s says nothing when the chat was told, or an older app answers',
      async (way) => {
        answer = { plan: PLAN, trackedPlanFilePath: '' };
        await WAYS[way]?.();
        expect(notices()).toEqual([]);
      },
    );
  });
}
