export interface RendererCodeCacheSchemeStatus {
  active: boolean;
  fellBack: boolean;
  switchBackFailed: boolean;
}

type StatusSource = () => RendererCodeCacheSchemeStatus;

let source: StatusSource | null = null;

export function setRendererCodeCacheSchemeStatusSource(
  next: StatusSource | null,
): void {
  source = next;
}

export function getRendererCodeCacheSchemeStatus(): RendererCodeCacheSchemeStatus {
  return (
    source?.() ?? { active: false, fellBack: false, switchBackFailed: false }
  );
}
