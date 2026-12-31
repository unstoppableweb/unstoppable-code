export const rendererSurface = (): string =>
  (typeof document === 'undefined'
    ? undefined
    : document.body.dataset.rendererSurface) ?? 'app-advisor';
