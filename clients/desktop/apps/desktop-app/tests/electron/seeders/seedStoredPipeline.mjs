import path from 'node:path';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { writeJson } from './fsHelpers.mjs';

export function seedStoredPipeline({
  userDataDir,
  id,
  name,
  yaml,
  description = '',
}) {
  const pipelinesDir = path.join(userDataDir, 'pipelines');
  mkdirSync(pipelinesDir, { recursive: true });

  const filename = `${id}.yaml`;
  writeFileSync(path.join(pipelinesDir, filename), yaml, 'utf8');

  const indexPath = path.join(pipelinesDir, 'index.json');
  const existing = existsSync(indexPath)
    ? JSON.parse(readFileSync(indexPath, 'utf8'))
    : { pipelines: [] };
  const now = new Date().toISOString();
  existing.pipelines = [
    ...existing.pipelines.filter((entry) => entry.id !== id),
    {
      id,
      name,
      filename,
      description,
      icon: '',
      createdAt: now,
      updatedAt: now,
    },
  ];
  writeJson(indexPath, existing);
}
