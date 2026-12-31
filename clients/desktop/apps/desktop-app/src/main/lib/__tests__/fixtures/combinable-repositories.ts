import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRepository } from '../archive-restore-daemon-chats-suite';

const originIn = (folder: string, name: string): string =>
  pathToFileURL(path.join(folder, `${name}.git`)).href;

export function registerCombinableRepositories(
  timeoutMs: number,
): (repos: string, name: string) => Promise<string> {
  const templates = new Map<string, Promise<string>>();

  afterAll(async () => {
    const built = await Promise.allSettled(templates.values());
    templates.clear();
    for (const template of built)
      if (template.status === 'fulfilled')
        await rm(template.value, {
          recursive: true,
          force: true,
          maxRetries: 3,
        });
  }, timeoutMs);

  async function buildTemplate(name: string): Promise<string> {
    const folder = await mkdtemp(
      path.join(os.tmpdir(), 'canopy-combine-template-'),
    );
    try {
      const work = await createRepository(folder, name);
      execFileSync('git', [
        '-C',
        work,
        'remote',
        'set-url',
        'origin',
        originIn(folder, name),
      ]);
      return folder;
    } catch (error) {
      await rm(folder, { recursive: true, force: true, maxRetries: 3 });
      throw error;
    }
  }

  return async (repos, name): Promise<string> => {
    let building = templates.get(name);
    if (!building) {
      building = buildTemplate(name);
      templates.set(name, building);
    }
    const template = await building;
    for (const folder of [`${name}.git`, name])
      await cp(path.join(template, folder), path.join(repos, folder), {
        recursive: true,
        errorOnExist: true,
        force: false,
        filter: (source) => !source.endsWith('.lock'),
      });
    const work = path.join(repos, name);
    const config = path.join(work, '.git', 'config');
    const [before, after, ...others] = (await readFile(config, 'utf8')).split(
      originIn(template, name),
    );
    if (after === undefined || others.length > 0)
      throw new Error(`${name} does not name its origin exactly once`);
    await writeFile(config, `${before}${originIn(repos, name)}${after}`);
    return work;
  };
}
