import { collectPipelinePackageGarbage } from './pipeline-package-service';

let scheduled = false;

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
