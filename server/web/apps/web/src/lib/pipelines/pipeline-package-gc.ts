import { collectPipelinePackageGarbage } from './pipeline-package-service';

let scheduled = false;

/** Best-effort GC trigger that never blocks a package upload/commit response. */
export function schedulePipelinePackageGarbageCollection(): void {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    void collectPipelinePackageGarbage()
      .catch(() => undefined)
      .finally(() => {
        scheduled = false;
      });
  });
}
