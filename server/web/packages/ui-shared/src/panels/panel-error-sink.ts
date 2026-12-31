export type PanelErrorSink = (error: unknown) => void;

let registration: { readonly sink: PanelErrorSink } | null = null;

const reportedViews = new WeakSet<object>();

export function setPanelErrorSink(sink: PanelErrorSink): () => void {
  const own = { sink };
  registration = own;
  return (): void => {
    if (registration === own) registration = null;
  };
}

export function reportPanelError(view: object, error: unknown): void {
  const current = registration;
  if (current === null || reportedViews.has(view)) return;
  reportedViews.add(view);
  try {
    current.sink(error);
  } catch {}
}
