/**
 * CAN-8762: the boundaries of a paired computer's preview tabs on this
 * computer. The real BrowserService opens a tab in the remote-preview scope
 * through a stand-in for Remote Control's preview port, and the real scoped
 * browser action dispatcher serves agents' browser actions.
 *
 * - Agents never reach the scope: an agent's open is refused before the
 *   paired computer's partition is asked for, and every scoped browser
 *   action naming the scope (list, open, navigate) answers not found. A
 *   person's open still goes to the port.
 * - A preview keeps no state here: neither an open, even a refused one, nor
 *   loading the scope's browser state binds task files, which would write
 *   a lasting catalog keyed by the paired computer's id.
 * - No project takes the scope's id: allocating a new project's id skips it
 *   and the other app scopes' ids, so a project named "Remote Preview" can't
 *   share the preview tabs' browser state keys.
 */
import { allocateSafeWorkspaceId } from '@canopy/core-runtime/node/identifiers';
import type { W5CommitLogFileStore } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import { allocateWorkspaceIdentity } from '@canopy/desktop-shared/node/w5-routed-writes/workspace-create-records';
import { REMOTE_PREVIEW_BROWSER_PROJECT_ID } from '@canopy/execution-engine/types/browser';
import { BrowserService } from '../../browser/browser-service';
import {
  dispatchScopedBrowserAction,
  type DispatchWorktreeActionInput,
  type WorktreeActionRuntime,
} from '../../canopy-tools/worktree-actions';

const DEVICE = 'studio-device';
const UNAVAILABLE = "Studio isn't offering web preview.";
const AGENTS_REFUSED = "Agents can't use a paired computer's preview tabs.";

function previewBrowser(): {
  browser: BrowserService;
  partitionAsked: string[];
} {
  const partitionAsked: string[] = [];
  const browser = new BrowserService({
    getWindow: (): null => null,
    remotePreview: {
      partition: (deviceId: string): Promise<string> => {
        partitionAsked.push(deviceId);
        return Promise.reject(new Error(UNAVAILABLE));
      },
      hostWindow: (): null => null,
      remoteSender: (): null => null,
      answerProxyLogin: (): boolean => false,
      session: (): null => null,
      trustCertificate: (): Promise<'unavailable'> =>
        Promise.resolve('unavailable'),
    },
  });
  return { browser, partitionAsked };
}

const previewRequest = {
  projectId: REMOTE_PREVIEW_BROWSER_PROJECT_ID,
  worktreeId: DEVICE,
  url: 'http://localhost:5173/',
};

describe('remote preview scope boundaries: agents, state and access (CAN-8762)', () => {
  it("refuses an agent's open before the paired computer's partition is asked for", async () => {
    const { browser, partitionAsked } = previewBrowser();
    await expect(browser.create(previewRequest, 'agent')).rejects.toThrow(
      AGENTS_REFUSED,
    );
    expect(partitionAsked).toEqual([]);
    // A person's open goes to the port, which refuses it while no preview
    // is offered.
    await expect(browser.create(previewRequest)).rejects.toThrow(UNAVAILABLE);
    expect(partitionAsked).toEqual([DEVICE]);
  });

  it('answers every scoped agent browser action in the preview scope with not found', async () => {
    const runtime = {
      projectId: REMOTE_PREVIEW_BROWSER_PROJECT_ID,
      worktreeId: DEVICE,
      chatId: 'advisor-chat',
      cwd: '/',
      getWindow: (): null => null,
    } as unknown as WorktreeActionRuntime;
    const actions = [
      { type: 'browser.list' },
      { type: 'browser.open', url: 'http://localhost:5173/' },
      { type: 'browser.navigate', url: 'http://localhost:5173/admin' },
    ] as unknown as DispatchWorktreeActionInput['action'][];
    for (const action of actions) {
      const answer = await dispatchScopedBrowserAction({ action }, runtime);
      expect([action.type, answer.ok, answer.ok ? null : answer.error]).toEqual(
        [action.type, false, { code: 'not_found', message: AGENTS_REFUSED }],
      );
    }
  });

  it("never gives a new project the preview scope's id, or another app scope's", async () => {
    // Both allocators: the project ID allocator and W5 project creation's.
    const noReservations = {
      readReservations: (): Promise<never[]> => Promise.resolve([]),
    } as unknown as W5CommitLogFileStore;
    for (const [name, id] of [
      ['Remote Preview', 'remote-preview'],
      ['App OAuth', 'app-oauth'],
      ['Shared container viewer', 'shared-container-viewer'],
    ])
      expect([
        name,
        allocateSafeWorkspaceId(name, new Set()),
        await allocateWorkspaceIdentity(noReservations, name, []),
      ]).toEqual([name, `${id}-2`, `${id}-2`]);
    expect(allocateSafeWorkspaceId('Remote preview app', new Set())).toBe(
      'remote-preview-app',
    );
  });

  it('saves no browser state and writes no task files for a preview, even one that is refused', async () => {
    const { browser } = previewBrowser();
    const bind = jest.spyOn(browser.taskFiles, 'bind');
    await expect(browser.create(previewRequest)).rejects.toThrow(UNAVAILABLE);
    // Loading the scope's state finds nothing saved and binds nothing.
    await expect(
      browser.loadWorktreeState(REMOTE_PREVIEW_BROWSER_PROJECT_ID, DEVICE),
    ).resolves.toMatchObject({ status: 'missing', state: null });
    expect(bind).not.toHaveBeenCalled();
  });
});
