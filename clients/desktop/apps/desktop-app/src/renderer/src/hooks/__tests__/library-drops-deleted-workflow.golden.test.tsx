/** @jest-environment jsdom */
import '../../cloud-chats/__tests__/jsdom-globals';
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  AutomationMutationResponse,
  AutomationsListResponse,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import type { PipelineInfo } from '@canopy/execution-engine/types/pipeline';
import { projectLibraryRows } from '@/lib/workflows/library-projection';
import { useAutomationsStore } from '@/stores/automationsStore';
import { usePipelineList } from '../usePipelineList';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// CAN-8558: a workflow page's Delete removes its pipeline with its schedules
// (CAN-5782). The open Library lists the schedules from the automations store
// and the pipelines from the pipeline list, so the row must leave as soon as
// main reports the delete, in this window or another, and stay on a refusal.

const NOW = Date.parse('2026-12-01T09:00:00.000Z');
const PIPELINE_ID = 'daily-digest';

const pipeline: PipelineInfo = {
  id: PIPELINE_ID,
  name: 'Daily digest',
  filename: `${PIPELINE_ID}.yaml`,
  description: '',
  icon: 'workflow',
  createdAt: '2026-11-30T09:00:00.000Z',
  updatedAt: '2026-11-30T09:00:00.000Z',
  source: 'user',
  readonly: false,
};

const schedule: ScheduledActivity = {
  version: 1,
  id: 'activity-digest',
  name: 'Daily digest',
  enabled: true,
  schedule: { kind: 'cron', expression: '0 9 * * *', timezone: 'local' },
  action: { type: 'worktree_pipeline', pipelineId: PIPELINE_ID },
  createdAt: '2026-11-30T09:00:00.000Z',
  updatedAt: '2026-11-30T09:00:00.000Z',
  failureCount: 0,
  workflowSchedule: {
    pipelineId: PIPELINE_ID,
    owner: true,
    agentOrigin: false,
  },
};

interface MainState {
  pipelines: PipelineInfo[];
  activities: ScheduledActivity[];
}

let main: MainState;
let listCalls: number;
let changedListeners: Array<(snapshot: AutomationsListResponse) => void>;
let deleteAnswer: AutomationMutationResponse;
let rowNames: string[];
let root: Root | null;
let container: HTMLDivElement | null;

function snapshot(): AutomationsListResponse {
  return { activities: [...main.activities], recentRuns: [] };
}

/** Main's broadcast, which reaches every window. */
function broadcast(): void {
  for (const listener of changedListeners) listener(snapshot());
}

function installWindow(): void {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      loadPreferences: () => Promise.resolve({}),
      loadCanopyCloudAccount: () => Promise.resolve(null),
      automations: {
        list: () => Promise.resolve(snapshot()),
        onChanged: (listener: (next: AutomationsListResponse) => void) => {
          changedListeners.push(listener);
          return (): void => {
            changedListeners = changedListeners.filter(
              (entry) => entry !== listener,
            );
          };
        },
        // Main deletes the pipeline, then the schedules, then broadcasts.
        delete: (): Promise<AutomationMutationResponse> => {
          if (deleteAnswer.ok) {
            main = { pipelines: [], activities: [] };
            broadcast();
          }
          return Promise.resolve(deleteAnswer);
        },
      },
    },
  });
  Object.defineProperty(window, 'pipelines', {
    configurable: true,
    value: {
      list: () => {
        listCalls += 1;
        return Promise.resolve({ success: true, data: [...main.pipelines] });
      },
      discoverProject: () => Promise.resolve({ success: true, data: [] }),
      listShared: () => Promise.resolve({ success: true, data: { items: [] } }),
    },
  });
}

/** The Library's two lists, projected into its rows the way the tab does. */
function Library(): null {
  const { pipelines } = usePipelineList();
  const activities = useAutomationsStore((state) => state.activities);
  useEffect(() => {
    const store = useAutomationsStore.getState();
    const unsubscribe = store.subscribeBridge();
    void store.hydrate();
    return unsubscribe;
  }, []);
  rowNames = projectLibraryRows({
    activities,
    recentRuns: [],
    pipelines,
    disabledPipelineIds: new Set(),
    executions: [],
    sharedAutomations: [],
    now: NOW,
    nextRun: () => null,
    projectName: () => undefined,
    chatTitle: () => undefined,
  }).map((row) => row.name);
  return null;
}

/** Lets every pending IPC answer and re-render land inside one act. */
async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 3; i += 1)
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
  });
}

async function openLibrary(): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(<Library />);
  });
  await settle();
}

beforeEach(() => {
  main = { pipelines: [pipeline], activities: [schedule] };
  listCalls = 0;
  changedListeners = [];
  deleteAnswer = { ok: true };
  rowNames = [];
  useAutomationsStore.setState({
    activities: [],
    recentRuns: [],
    hydrated: false,
    loading: false,
    error: null,
    mutationError: null,
  });
  installWindow();
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  container?.remove();
  root = null;
  container = null;
});

describe('Library after a workflow delete (CAN-8558)', () => {
  it('drops the deleted workflow from the open Library', async () => {
    await openLibrary();
    expect(rowNames).toEqual(['Daily digest']);

    await act(async () => {
      await useAutomationsStore
        .getState()
        .deleteActivity(schedule.id, { workflow: true });
    });
    await settle();

    expect(main.pipelines).toEqual([]);
    expect(rowNames).toEqual([]);
  });

  it('drops a workflow another window deleted', async () => {
    await openLibrary();
    expect(rowNames).toEqual(['Daily digest']);

    main = { pipelines: [], activities: [] };
    act(() => {
      broadcast();
    });
    await settle();

    expect(rowNames).toEqual([]);
  });

  it('keeps the row when the delete is refused', async () => {
    await openLibrary();
    const loads = listCalls;
    deleteAnswer = { ok: false, error: 'Activity is running.' };

    let answer: AutomationMutationResponse | undefined;
    await act(async () => {
      answer = await useAutomationsStore
        .getState()
        .deleteActivity(schedule.id, { workflow: true });
    });
    await settle();

    expect(answer).toEqual({ ok: false, error: 'Activity is running.' });
    expect(rowNames).toEqual(['Daily digest']);
    expect(listCalls).toBe(loads);
  });
});
