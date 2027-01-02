const KEPT_MS = 5 * 60_000;
const READ_MS = 10_000;

async function loadCatalog(): Promise<unknown> {
  const { loadAccountCodexModelCatalog } =
    await import('./agent-host-in-process');
  return loadAccountCodexModelCatalog(AbortSignal.timeout(READ_MS));
}

function listedModels(catalog: unknown): ReadonlySet<string> {
  const models: unknown =
    typeof catalog === 'object' && catalog !== null
      ? Reflect.get(catalog, 'models')
      : undefined;
  if (!Array.isArray(models))
    throw new Error('Codex listed no models for this account.');
  return new Set(
    models.flatMap((entry: unknown) => {
      if (typeof entry !== 'object' || entry === null) return [];
      const slug: unknown = Reflect.get(entry, 'slug');
      const visibility: unknown = Reflect.get(entry, 'visibility');
      return typeof slug === 'string' &&
        (visibility === undefined || visibility === 'list')
        ? [slug]
        : [];
    }),
  );
}

export function createDaemonCodexAccountModels(
  load: () => Promise<unknown> = loadCatalog,
  now: () => number = Date.now,
): () => Promise<ReadonlySet<string>> {
  let kept:
    | { readonly at: number; readonly models: Promise<ReadonlySet<string>> }
    | undefined;
  return () => {
    if (kept && now() - kept.at < KEPT_MS) return kept.models;
    const reading = { at: now(), models: load().then(listedModels) };
    kept = reading;
    reading.models.catch(() => {
      if (kept === reading) kept = undefined;
    });
    return reading.models;
  };
}
