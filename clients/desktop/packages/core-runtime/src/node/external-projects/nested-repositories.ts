import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { compareText } from './file-head';

export interface NestedRepositoryScan {
  repositories: string[];
  complete: boolean;
}

export const NESTED_REPOSITORY_MAX_DEPTH = 2;
export const NESTED_REPOSITORY_DIRECTORY_BUDGET = 400;

export async function findNestedRepositories(
  root: string,
): Promise<NestedRepositoryScan> {
  const queue = [{ directory: root, depth: 0 }];
  const repositories: string[] = [];
  let complete = true;
  let reads = 0;
  for (let index = 0; index < queue.length; index += 1) {
    if (reads >= NESTED_REPOSITORY_DIRECTORY_BUDGET) {
      complete = false;
      break;
    }
    const entry = queue[index];
    if (!entry) continue;
    reads += 1;
    try {
      const children = await readdir(entry.directory, { withFileTypes: true });
      const marker = children.some(
        (child) =>
          child.name === '.git' && (child.isDirectory() || child.isFile()),
      );
      if (marker) {
        repositories.push(entry.directory);
        continue;
      }
      if (entry.depth >= NESTED_REPOSITORY_MAX_DEPTH) continue;
      const eligible = children
        .filter((child) => !child.name.startsWith('.') && child.isDirectory())
        .sort((a, b) => compareText(a.name, b.name));
      for (const child of eligible) {
        queue.push({
          directory: path.join(entry.directory, child.name),
          depth: entry.depth + 1,
        });
      }
    } catch {
      complete = false;
    }
  }
  return { repositories: repositories.sort(compareText), complete };
}
