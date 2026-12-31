// CAN-7524: a jest.mock factory for main's daemon definitions route module.
// main's startup registers the in-process daemon route of
// daemon-store-definition-route.ts, and main's reads take that route too, as
// they take the daemon's in production. It loads the fixture only when main
// calls, never while the mocked module is being built. Test-only.
import type * as RouteModule from '../../../canopy-runtime/daemon-pipeline-definition-route';
import type * as DaemonStoreRoute from './daemon-store-definition-route';

const fixture = (): typeof DaemonStoreRoute =>
  jest.requireActual<typeof DaemonStoreRoute>(
    './daemon-store-definition-route',
  );

/**
 * For `jest.mock('<path>/canopy-runtime/daemon-pipeline-definition-route',
 * () => jest.requireActual<typeof Mock>('<path>/daemon-store-desktop-route-mock')
 * .desktopRouteThroughDaemonStore())`.
 */
export function desktopRouteThroughDaemonStore(): typeof RouteModule {
  const overrides: Partial<typeof RouteModule> & { __esModule: true } = {
    __esModule: true,
    registerDesktopPipelineDefinitionRoute: (): void => {
      fixture().registerDaemonStoreDefinitionRoute();
    },
    getDesktopPipelineDefinitionRoute: () =>
      fixture().currentDaemonStoreDefinitionRoute(),
  };
  let actual: typeof RouteModule | undefined;
  const loadActual = (): typeof RouteModule => {
    actual ??= jest.requireActual<typeof RouteModule>(
      '../../../canopy-runtime/daemon-pipeline-definition-route',
    );
    return actual;
  };
  // Resolve other exports lazily so circular imports through
  // pipeline-definition-dispatch don't evaluate TDZ getters during jest.mock.
  return new Proxy(overrides as typeof RouteModule, {
    get(target, property, receiver): unknown {
      if (Reflect.has(target, property)) {
        return Reflect.get(target, property, receiver);
      }
      return Reflect.get(loadActual(), property);
    },
    has(target, property): boolean {
      return (
        Reflect.has(target, property) || Reflect.has(loadActual(), property)
      );
    },
    ownKeys(target): Array<string | symbol> {
      return [
        ...new Set([
          ...Reflect.ownKeys(target),
          ...Reflect.ownKeys(loadActual()),
        ]),
      ];
    },
    getOwnPropertyDescriptor(target, property): PropertyDescriptor | undefined {
      return (
        Reflect.getOwnPropertyDescriptor(target, property) ??
        Reflect.getOwnPropertyDescriptor(loadActual(), property)
      );
    },
  });
}
