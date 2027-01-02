import type { UsageLimitedChatEntry } from '@canopy/desktop-shared/types';
import { forgetDoMock } from '../../__tests__/forgetDoMock';
import type * as ResumeModule from '../ipc/usage-limited-chats';
import type * as RegistryModule from '../lib/usage-limited-chats-registry';

const SESSION = '@canopy/core-runtime/node/agent/session';
const REUSE = '../lib/turn-session-reuse';

export interface ResumeBackgroundHost {
  quit(): Promise<UsageLimitedChatEntry>;
  serve(): () => void;
  run(
    use: (app: {
      resume: typeof ResumeModule;
      registry: typeof RegistryModule;
    }) => Promise<void>,
  ): Promise<void>;
  readonly target: Parameters<
    typeof ResumeModule.handleResumeUsageLimitedChats
  >[0]['targets'][number];
  sent(): number;
}

function partly(path: string, overrides: Record<string, unknown>): object {
  const actual = (): Record<string | symbol, unknown> =>
    jest.requireActual<Record<string | symbol, unknown>>(path);
  return new Proxy(overrides, {
    get: (own, name): unknown =>
      typeof name === 'string' && name in own ? own[name] : actual()[name],
    has: (own, name): boolean => name in own || name in actual(),
  });
}

export function registerResumeBackgroundWorkSuite(
  host: ResumeBackgroundHost,
): void {
  it('CAN-9908 a Resume that would replace the session waits while its background work runs, keeps its record, and is sent once after', async () => {
    const recorded = await host.quit();
    const stopServing = host.serve();
    const chat = { background: true, replaces: true };
    jest.doMock(SESSION, () =>
      partly(SESSION, {
        chatHasNativeBackgroundWork: (): boolean => chat.background,
      }),
    );
    jest.doMock(REUSE, () =>
      partly(REUSE, {
        decideTurnSessionReuse: (): Promise<unknown> =>
          Promise.resolve(
            chat.replaces
              ? {
                  kind: 'recycle',
                  changedOptions: ['model'],
                  recreateReasons: [],
                }
              : { kind: 'reuse' },
          ),
        holdsForBackgroundWork: (
          _target: unknown,
          decision: { kind: string },
        ): boolean => decision.kind === 'recycle' && chat.background,
      }),
    );
    const before = host.sent();
    try {
      await host.run(async ({ resume, registry }) => {
        const click = (): ReturnType<
          typeof resume.handleResumeUsageLimitedChats
        > =>
          resume.handleResumeUsageLimitedChats(
            { targets: [host.target] },
            () => null,
          );
        await expect(click()).resolves.toEqual({
          resumedCount: 0,
          failedTargets: [host.target],
          heldTargets: [host.target],
          refusalReason: expect.stringContaining('background work') as unknown,
        });
        expect(host.sent()).toBe(before);
        expect(await registry.readUsageLimitedChats(true)).toEqual([recorded]);

        chat.background = false;
        await expect(click()).resolves.toEqual({
          resumedCount: 1,
          failedTargets: [],
        });
        expect(host.sent()).toBe(before + 1);
        expect(await registry.readUsageLimitedChats(true)).toEqual([]);
      });
    } finally {
      stopServing();
      for (const path of [SESSION, REUSE]) forgetDoMock(jest, path);
    }
  });
}
