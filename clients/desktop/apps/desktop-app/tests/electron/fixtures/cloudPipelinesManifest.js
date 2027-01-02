export async function loadCloudRunOperations() {
  const webCoreWire =
    await import('../../../src/main/canopy-runtime/renderer-relay/__tests__/web-core-wire.ts');
  return (webCoreWire.default ?? webCoreWire)
    .CORE_PIPELINE_CLOUD_RUN_OPERATIONS;
}

const kindOf = (name) =>
  name.endsWith('.events')
    ? 'stream'
    : /\.(get|list|read)$/.test(name)
      ? 'query'
      : 'instruction';

export function cloudRunManifestOperations(available, cloudRunOperations) {
  if (!available) return [];
  return [
    ...cloudRunOperations.map((name) => ({
      name,
      kind: kindOf(name),
      version: 1,
      placement: 'target-selectable',
      requiredGrants: [
        kindOf(name) === 'instruction'
          ? 'core.pipeline.write'
          : 'core.pipeline.read',
      ],
      available: true,
    })),
    {
      name: 'core.cost.cloudRun.get',
      kind: 'query',
      version: 1,
      placement: 'core-only',
      requiredGrants: ['core.cost.read'],
      available: true,
    },
  ];
}
