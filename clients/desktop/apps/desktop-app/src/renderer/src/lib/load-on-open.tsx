import { useEffect, useState, type ComponentType, type ReactNode } from 'react';

type LoadOnOpen<P> = ((props: P & { fallback?: ReactNode }) => ReactNode) & {
  readonly load: () => Promise<ComponentType<P>>;
};

export function loadOnOpen<P extends object>(
  importComponent: () => Promise<ComponentType<P>>,
): LoadOnOpen<P> {
  let loaded: ComponentType<P> | undefined;
  let pending: Promise<ComponentType<P>> | undefined;
  let failure: { error: unknown } | undefined;
  const load = (): Promise<ComponentType<P>> =>
    (pending ??= importComponent().then(
      (component) => (loaded = component),
      (error: unknown) => {
        pending = undefined;
        throw error;
      },
    ));
  function LoadedOnOpen(props: P & { fallback?: ReactNode }): ReactNode {
    const [settled, setSettled] = useState(
      () => loaded !== undefined || failure !== undefined,
    );
    useEffect(() => {
      if (settled) return;
      void load().then(
        () => setSettled(true),
        (error: unknown) => {
          failure = { error };
          setSettled(true);
        },
      );
    }, [settled]);
    if (loaded) {
      const Component = loaded;
      return <Component {...props} />;
    }
    if (failure) throw failure.error;
    return props.fallback;
  }
  return Object.assign(LoadedOnOpen, { load });
}
