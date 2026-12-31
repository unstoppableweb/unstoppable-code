import type {
  PipelinePackageManifestV1,
  PipelinePackageResource,
} from '@canopy/protocol/pipelines';

export function computeRequiredResourceIds(
  manifest: PipelinePackageManifestV1,
): Set<string> {
  return computeResourceClosureIds(
    manifest,
    manifest.bindings.flatMap((binding) => binding.resourceIds),
  );
}

export function computeResourceClosureIds(
  manifest: PipelinePackageManifestV1,
  rootResourceIds: readonly string[],
): Set<string> {
  const byId = new Map<string, PipelinePackageResource>(
    manifest.resources.map((resource) => [resource.id, resource]),
  );
  const included = new Set<string>();
  const queue = [...rootResourceIds];
  while (queue.length > 0) {
    const next = queue.pop();
    if (next === undefined || included.has(next)) continue;
    const resource = byId.get(next);
    if (!resource) continue;
    included.add(next);
    queue.push(...resource.dependencyResourceIds);
  }
  return included;
}

export function describeDependencyReason(
  manifest: PipelinePackageManifestV1,
  resourceId: string,
): string | null {
  const byId = new Map<string, PipelinePackageResource>(
    manifest.resources.map((resource) => [resource.id, resource]),
  );
  const boundIds = new Set(
    manifest.bindings.flatMap((binding) => binding.resourceIds),
  );
  if (boundIds.has(resourceId)) return null;

  const queue: string[][] = Array.from(boundIds, (id) => [id]);
  const seen = new Set<string>(boundIds);
  while (queue.length > 0) {
    const path = queue.shift();
    if (!path) break;
    const tailId = path[path.length - 1];
    if (tailId === undefined) continue;
    const tail = byId.get(tailId);
    if (!tail) continue;
    for (const dependencyId of tail.dependencyResourceIds) {
      const nextPath = [...path, dependencyId];
      if (dependencyId === resourceId) {
        const labels = nextPath.map(
          (id) =>
            byId.get(id)?.invocationKeys[0] ?? byId.get(id)?.displayName ?? id,
        );
        return `Required by ${labels.join(' → ')}`;
      }
      if (seen.has(dependencyId)) continue;
      seen.add(dependencyId);
      queue.push(nextPath);
    }
  }
  return null;
}
