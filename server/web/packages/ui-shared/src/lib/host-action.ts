export type HostAction<F> =
  | { readonly available: true; readonly run: F }
  | { readonly available: false; readonly reason: string };
