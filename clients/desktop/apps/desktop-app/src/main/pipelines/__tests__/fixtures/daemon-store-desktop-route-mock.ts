import type * as DefinitionAdapter from '../../../canopy-runtime/core-pipeline-definition-adapter';
import type * as RouteModule from '../../../canopy-runtime/daemon-pipeline-definition-route';
import type * as DaemonStoreRoute from './daemon-store-definition-route';

const fixture = (): typeof DaemonStoreRoute =>
  jest.requireActual<typeof DaemonStoreRoute>(
    './daemon-store-definition-route',
  );

export function desktopRouteThroughDaemonStore(): typeof RouteModule {
  const overrides: Partial<typeof RouteModule> & { __esModule: true } = {
    __esModule: true,
    getDesktopPipelineDefinitionRoute: () =>
      fixture().currentDaemonStoreDefinitionRoute() as ReturnType<
        (typeof RouteModule)['getDesktopPipelineDefinitionRoute']
      >,
  };
  let actual: typeof RouteModule | undefined;
  const loadActual = (): typeof RouteModule => {
    actual ??= jest.requireActual<typeof RouteModule>(
      '../../../canopy-runtime/daemon-pipeline-definition-route',
    );
    return actual;
  };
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

export function inProcessDefinitionAdapter(): typeof DefinitionAdapter {
  const actual = jest.requireActual<typeof DefinitionAdapter>(
    '../../../canopy-runtime/core-pipeline-definition-adapter',
  );
  return {
    ...actual,
    createRoutedCorePipelineDefinitionAdapter:
      actual.createCorePipelineDefinitionAdapter,
  };
}
