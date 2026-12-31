import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type * as WorkspaceReadRoute from '../../lib/daemon-workspace-read-route';

/*
 * CAN-9912 L6 ghref B: Electron main forwards `core.workspace.cowork.folder.check`
 * to core-daemon on its own session and never answers it in process (Mike
 * 12:14Z). Runs inside the workspace fail-closed describe, on its doubles:
 * the daemon session, its health and the host platform.
 */

const OPERATION = 'core.workspace.cowork.folder.check';

export interface CoworkFolderForwardSuiteContext {
  readonly route: () => typeof WorkspaceReadRoute;
  readonly connect: jest.Mock<Promise<{ client: unknown }>, [unknown, unknown]>;
  readonly query: jest.Mock<Promise<unknown>, [string, unknown]>;
  readonly sessionSignal: () => AbortSignal;
  readonly window: CanopyCallerDescriptor;
  readonly outages: readonly [string, () => void, string | null][];
  readonly notFound: () => Error;
}

export function registerCoworkFolderForwardSuite(
  context: CoworkFolderForwardSuiteContext,
): void {
  describe('the Cowork folder check is forwarded to core-daemon only (CAN-9912 L6)', () => {
    const UNAVAILABLE = {
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    };
    let advertised = true;

    beforeEach(() => {
      advertised = true;
      context.connect.mockImplementation(() =>
        Promise.resolve({
          client: {
            query: (operation: string, params: unknown) =>
              context.query(operation, params),
            manifest: {
              has: (kind: string, operation: string): boolean =>
                advertised && kind === 'operations' && operation === OPERATION,
            },
            signal: context.sessionSignal(),
          },
        }),
      );
    });

    const check = (): Promise<unknown> =>
      context
        .route()
        .readCoworkFolderCheckInDaemon({ workspaceId: 'ws-1' }, context.window);

    it.each([
      [{ kind: 'managed' }],
      [{ kind: 'external', status: 'present', folderName: 'Notes' }],
      [
        {
          kind: 'external',
          status: 'missing',
          folderName: 'Notes',
          code: 'cowork_folder_missing',
          message: 'The folder "Notes" is missing.',
        },
      ],
    ])('answers with the daemon status %j, as sent', async (status) => {
      context.query.mockResolvedValue(status);
      await expect(check()).resolves.toEqual(status);
      expect(context.query).toHaveBeenCalledWith(OPERATION, {
        workspaceId: 'ws-1',
      });
    });

    it('passes the daemon not_found through unchanged', async () => {
      context.query.mockRejectedValue(context.notFound());
      await expect(check()).rejects.toMatchObject({
        payload: {
          kind: 'not_found',
          message: 'Chat project not found',
          retry: { kind: 'never' },
        },
      });
    });

    it('refuses as unavailable when the daemon does not serve the check', async () => {
      advertised = false;
      await expect(check()).rejects.toMatchObject(UNAVAILABLE);
      expect(context.query).not.toHaveBeenCalled();
    });

    it.each(
      context.outages.map(([label, arrange]) => [label, arrange] as const),
    )(
      'refuses as unavailable, with no in-process answer, when %s',
      async (_label, arrange) => {
        arrange();
        await expect(check()).rejects.toMatchObject(UNAVAILABLE);
      },
    );

    it("main's dispatcher handler forwards with the caller and never reads in process", async () => {
      const { createCoworkFolderAdapter } =
        await import('../cowork-folder-adapter');
      const handler = createCoworkFolderAdapter()[OPERATION];
      context.query.mockResolvedValue({ kind: 'managed' });
      await expect(
        handler({ workspaceId: 'ws-1' }, { caller: context.window }),
      ).resolves.toEqual({ kind: 'managed' });
      expect(context.query).toHaveBeenCalledWith(OPERATION, {
        workspaceId: 'ws-1',
      });
      // A latched daemon: unavailable, and no answer from main itself.
      const [, latch] = context.outages[0] ?? [];
      latch?.();
      context.query.mockClear();
      await expect(
        handler({ workspaceId: 'ws-1' }, { caller: context.window }),
      ).rejects.toMatchObject(UNAVAILABLE);
      expect(context.query).not.toHaveBeenCalled();
    });
  });
}
