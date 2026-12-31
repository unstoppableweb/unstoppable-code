import { readFile } from 'node:fs/promises';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .flatMap((key) =>
        value[key] === undefined ? [] : [[key, canonical(value[key])]],
      ),
  );
}

export async function persistedMarkerMatches(
  path: string,
  marker: object,
): Promise<boolean> {
  try {
    const persisted: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!isRecord(persisted)) return false;
    const fields = Object.fromEntries(
      Object.entries(persisted).filter(([key]) => key !== 'updatedAt'),
    );
    const written: unknown = JSON.parse(JSON.stringify(marker));
    return (
      JSON.stringify(canonical(fields)) === JSON.stringify(canonical(written))
    );
  } catch {
    return false;
  }
}
