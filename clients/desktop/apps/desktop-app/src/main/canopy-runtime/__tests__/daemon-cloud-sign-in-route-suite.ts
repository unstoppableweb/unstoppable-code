/**
 * CAN-9905 desktop Cloud sign-in step route golden suite.
 *
 * Exercises `runCloudSignInStepInDaemon` (canopy-cloud/daemon-cloud-sign-in-route.ts):
 * 1. A step goes to this build's daemon over the trusted connection
 *    (`core.integration.cloudAccount.trusted`), only after the daemon's Cloud
 *    endpoint matches main's own, and its answer comes back unchanged.
 * 2. Every daemon that cannot take the step (route off, latched health, an
 *    outage, another build, an operation not offered, another Cloud, a
 *    local-only refusal, any other refusal) is a classified
 *    `DaemonCloudSignInUnavailableError`, after only the calls each case
 *    reaches; the step's params (a password here) never reach a daemon that
 *    failed a guard.
 * 3. No configured Cloud rejects with main's own error, before any attach.
 */
import type * as CloudSignInRouteModule from '../../canopy-cloud/daemon-cloud-sign-in-route';

export function registerDaemonCloudSignInRouteSuite(): void {
  describe('Cloud sign-in step route (CAN-9905)', () => {
    const BASE = 'https://cloud.example.test';
    const get = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
    const filesContext = jest.fn<Promise<unknown>, []>();
    const query = jest.fn<Promise<unknown>, [string, unknown, unknown]>();
    const instruction = jest.fn<Promise<unknown>, [string, unknown, unknown]>();
    let routeSelected = true;
    let latched = false;
    let anotherBuild = false;
    let cloud: string | null = BASE;
    let offered = new Set<string>();
    let route: typeof CloudSignInRouteModule;
    const STEP = {
      action: 'email',
      state: 'state-0123456789abcdef',
      correlationId: '0123456789abcdef',
      request: {
        method: 'email-sign-in',
        email: 'person@example.test',
        password: 'secret-password',
      },
      client: {
        name: 'Desktop',
        deviceId: 'device-1',
        version: '1.0.0',
        hostname: null,
      },
    } as const;

    beforeAll(async () => {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../electron-daemon-access', () => ({
          getElectronDaemonConnections: (): unknown => ({
            get: (caller: unknown, signal: unknown) => get(caller, signal),
          }),
          getElectronDaemonFilesContext: (): Promise<unknown> => filesContext(),
          isAdmittedAnotherBuildDaemon: (): boolean => anotherBuild,
        }));
        jest.doMock('../electron-daemon-runtime-client', () => ({
          ...jest.requireActual<object>('../electron-daemon-runtime-client'),
          getDaemonDomainRoute: (): unknown => (routeSelected ? {} : null),
        }));
        jest.doMock('../electron-daemon-health', () => ({
          ...jest.requireActual<object>('../electron-daemon-health'),
          getElectronDaemonHealth: (): unknown => ({
            isLatched: (): boolean => latched,
          }),
        }));
        jest.doMock('../../canopy-cloud/config', () => ({
          ...jest.requireActual<object>('../../canopy-cloud/config'),
          getCanopyCloudBaseUrl: (): string => {
            if (cloud === null) throw new Error('no Cloud');
            return cloud;
          },
        }));
        route = await import('../../canopy-cloud/daemon-cloud-sign-in-route');
      });
    });
    afterAll(() => {
      for (const path of [
        '../electron-daemon-access',
        '../electron-daemon-runtime-client',
        '../electron-daemon-health',
        '../../canopy-cloud/config',
      ])
        jest.dontMock(path);
    });
    function reset(): void {
      routeSelected = true;
      latched = false;
      anotherBuild = false;
      cloud = BASE;
      offered = new Set([
        'core.integration.cloudAccount.endpoint.get',
        'core.integration.cloudAccount.signIn.step',
      ]);
      filesContext.mockReset().mockResolvedValue({ authorityId: 'local' });
      query.mockReset().mockResolvedValue({ baseUrl: `${BASE}/` });
      instruction.mockReset().mockResolvedValue({ outcome: 'ok' });
      get.mockReset().mockResolvedValue({
        client: {
          identity: {},
          manifest: {
            has: (_kind: string, name: string) => offered.has(name),
          },
          query,
          instruction,
        },
      });
    }
    beforeEach(reset);

    it('takes the step on this build’s daemon over the trusted connection, once its Cloud is main’s', async () => {
      instruction.mockResolvedValueOnce({ outcome: 'two_factor_required' });
      await expect(route.runCloudSignInStepInDaemon(STEP)).resolves.toEqual({
        outcome: 'two_factor_required',
      });
      expect(get).toHaveBeenCalledWith(
        {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:cloud-sign-in',
          authorityId: 'local',
          interfaceKind: 'desktop',
          grants: [
            'core.integration.read',
            'core.integration.write',
            'core.integration.cloudAccount.trusted',
          ],
        },
        expect.any(AbortSignal),
      );
      expect(query.mock.calls[0]?.slice(0, 2)).toEqual([
        'core.integration.cloudAccount.endpoint.get',
        {},
      ]);
      expect(instruction.mock.calls[0]?.slice(0, 2)).toEqual([
        'core.integration.cloudAccount.signIn.step',
        STEP,
      ]);
    });

    it('fails every step the daemon cannot take, after only the calls each case reaches', async () => {
      const down = (): Promise<never> => Promise.reject(new Error('down'));
      const localOnly = (): Promise<never> =>
        Promise.reject(
          Object.assign(new Error('blocked'), {
            payload: {
              kind: 'capability_unavailable',
              code: 'core.integration.cloudAccount.localOnly',
            },
          }),
        );
      // [label, arrange, reason, endpoint reads, steps sent]
      const cases: [string, () => void, string, number, number][] = [
        ['route off', () => void (routeSelected = false), 'route_off', 0, 0],
        ['latched health', () => void (latched = true), 'health_latched', 0, 0],
        [
          'files outage',
          () => filesContext.mockImplementation(down),
          'daemon_unavailable',
          0,
          0,
        ],
        [
          'session outage',
          () => get.mockImplementation(down),
          'daemon_unavailable',
          0,
          0,
        ],
        [
          'another build',
          () => void (anotherBuild = true),
          'another_build',
          0,
          0,
        ],
        [
          'endpoint not offered',
          () => offered.delete('core.integration.cloudAccount.endpoint.get'),
          'not_offered',
          0,
          0,
        ],
        [
          'step not offered',
          () => offered.delete('core.integration.cloudAccount.signIn.step'),
          'not_offered',
          0,
          0,
        ],
        [
          'endpoint refused',
          () => query.mockImplementation(down),
          'daemon_unavailable',
          1,
          0,
        ],
        [
          'another Cloud',
          () => query.mockResolvedValue({ baseUrl: 'https://other.test' }),
          'endpoint_mismatch',
          1,
          0,
        ],
        [
          'no Cloud on the daemon',
          () => query.mockResolvedValue({ baseUrl: null }),
          'endpoint_mismatch',
          1,
          0,
        ],
        [
          'local-only refusal',
          () => instruction.mockImplementation(localOnly),
          'local_only',
          1,
          1,
        ],
        [
          'step refused',
          () => instruction.mockImplementation(down),
          'daemon_unavailable',
          1,
          1,
        ],
      ];
      for (const [label, arrange, reason, reads, sends] of cases) {
        reset();
        arrange();
        const error: unknown = await route
          .runCloudSignInStepInDaemon(STEP)
          .then(
            () => null,
            (rejected: unknown) => rejected,
          );
        expect([
          label,
          error instanceof route.DaemonCloudSignInUnavailableError
            ? error.reason
            : String(error),
          query.mock.calls.length,
          instruction.mock.calls.length,
        ]).toEqual([label, reason, reads, sends]);
        // A daemon that failed a guard never received the password.
        if (sends === 0)
          expect(JSON.stringify(instruction.mock.calls)).not.toContain(
            'secret-password',
          );
      }
    });

    it('tells input the step refuses apart from a service outage', async () => {
      instruction.mockRejectedValueOnce(
        Object.assign(new Error('bad params'), {
          payload: { kind: 'invalid_argument' },
        }),
      );
      const error: unknown = await route.runCloudSignInStepInDaemon(STEP).then(
        () => null,
        (rejected: unknown) => rejected,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(route.DaemonCloudSignInUnavailableError);
      expect(String(error)).toContain(
        'Check the details you entered and try again.',
      );
    });

    it('rejects with main’s own error when no Cloud is configured, before any attach', async () => {
      cloud = null;
      await expect(route.runCloudSignInStepInDaemon(STEP)).rejects.toThrow(
        'no Cloud',
      );
      expect(get).not.toHaveBeenCalled();
    });

    it('rejects with the caller’s abort, not a daemon failure', async () => {
      const controller = new AbortController();
      get.mockImplementation(() => {
        controller.abort(new Error('cancelled by caller'));
        return new Promise<never>(() => undefined);
      });
      await expect(
        route.runCloudSignInStepInDaemon(STEP, controller.signal),
      ).rejects.toThrow('cancelled by caller');
      expect(instruction).not.toHaveBeenCalled();
    });
  });
}
