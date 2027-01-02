import { readdir, readlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, sep } from 'node:path';
import { BRAND } from '@canopy/brand/current';
import type { ApprovalPathReading } from '@canopy/protocol/approval-policy';
import {
  AGENT_SERVERS_FILE,
  AGENT_SETTINGS_FOLDERS,
  grantedFolder,
  isKeptByClaude,
  isSameName,
  NOT_AGENT_SETTINGS_WHEN_LINKED,
  PROJECT_REPOSITORIES_FOLDER,
  PROJECT_RUN_FILES,
  PROJECT_RUN_FOLDERS,
} from '../../lib/project-run-files';
import { resolveExistingAncestorPath } from './paths';

interface Place {
  readonly path: string;
  readonly real: string;
}

const MAX_WORK = 50_000;
const LINK_WORK = 10;
const MAX_LINKS_IN_A_ROW = 40;
const MAX_NAMES = 100;
const SEPARATORS = sep === '/' ? '/' : /[\\/]/;

const segmentsOf = (path: string): string[] => path.split(sep).filter(Boolean);

function segmentsInside(
  folder: readonly string[],
  path: readonly string[],
  caseInsensitive: boolean,
): readonly string[] | undefined {
  return folder.length <= path.length &&
    folder.every((name, index) =>
      isSameName(name, path[index], caseInsensitive),
    )
    ? path.slice(folder.length)
    : undefined;
}

async function linkedRunFiles(
  root: string,
  caseInsensitive: boolean,
): Promise<Place[] | undefined> {
  const linked: Place[] = [];
  const searched = new Set<string>();
  const rootSegments = segmentsOf(root);
  let work = MAX_WORK;

  const entriesOf = async (
    folder: string,
  ): Promise<{ folders: string[]; links: string[] }> => {
    const entries =
      work < 0
        ? []
        : await readdir(folder, { withFileTypes: true }).catch(() => []);
    work -= entries.length;
    return {
      folders: entries.flatMap((each) => (each.isDirectory() ? each.name : [])),
      links: entries.flatMap((each) =>
        each.isSymbolicLink() ? each.name : [],
      ),
    };
  };

  const follow = async (
    folder: Place,
    name: string,
    runPath = join(folder.path, name),
  ): Promise<Place> => {
    const path = join(folder.path, name);
    let { real } = folder;
    let links = 0;
    const left = [name];
    while (left.length > 0) {
      const segment = left.shift() ?? '';
      if (segment === '..') real = dirname(real);
      else if (segment !== '' && segment !== '.') {
        const next = join(real, segment);
        const link =
          work < 0 ? undefined : await readlink(next).catch(() => undefined);
        if (link === undefined) real = next;
        else {
          const at = join(
            (await resolveExistingAncestorPath(real, root)) ?? real,
            segment,
          );
          if (at !== path) linked.push({ path: runPath, real: at });
          work -= LINK_WORK;
          links += 1;
          if (links > MAX_LINKS_IN_A_ROW) return { path, real: path };
          const inside = isAbsolute(link)
            ? segmentsInside(rootSegments, segmentsOf(link), caseInsensitive)
            : undefined;
          if (inside) {
            real = root;
            left.unshift(...inside);
          } else {
            const start = isAbsolute(link) ? parse(link).root : '';
            if (start) real = start;
            left.unshift(...link.slice(start.length).split(SEPARATORS));
          }
        }
      }
    }
    return links === 0
      ? { path, real }
      : { path, real: (await resolveExistingAncestorPath(real, root)) ?? real };
  };

  const runFile = async (folder: Place, name: string): Promise<Place> => {
    const place = await follow(folder, name);
    if (place.real !== place.path) linked.push(place);
    return place;
  };

  const searchFolder = async ({ path, real }: Place): Promise<void> => {
    if (searched.has(real)) return;
    searched.add(real);
    const { folders, links } = await entriesOf(real);
    await Promise.all([
      ...folders.map((name) =>
        searchFolder({ path: join(path, name), real: join(real, name) }),
      ),
      ...links.map(async (name) =>
        searchFolder(await runFile({ path, real }, name)),
      ),
    ]);
  };

  const searchAgentSettings = async (folder: Place): Promise<void> => {
    const { folders, links } = await entriesOf(folder.real);
    const isSettings = (name: string): boolean =>
      !NOT_AGENT_SETTINGS_WHEN_LINKED.some((one) =>
        isSameName(one, name, caseInsensitive),
      );
    await Promise.all([
      ...folders.filter(isSettings).map((name) =>
        searchFolder({
          path: join(folder.path, name),
          real: join(folder.real, name),
        }),
      ),
      ...links
        .filter(isSettings)
        .map(async (name) => searchFolder(await runFile(folder, name))),
    ]);
  };

  const searchRepository = async (repository: Place): Promise<void> => {
    work -= LINK_WORK;
    await Promise.all([
      ...[...PROJECT_RUN_FILES, AGENT_SERVERS_FILE].map((name) =>
        runFile(repository, name),
      ),
      ...AGENT_SETTINGS_FOLDERS.map(async (name) =>
        searchAgentSettings(await runFile(repository, name)),
      ),
      ...BRAND.storage.projectConfigDirNames.map(async (name) => {
        const config = await follow(repository, name);
        await Promise.all(
          PROJECT_RUN_FOLDERS.map(async (folder) =>
            searchFolder(await runFile(config, folder)),
          ),
        );
      }),
    ]);
  };

  const project = { path: root, real: root };
  const repositories = await follow(project, PROJECT_REPOSITORIES_FOLDER, root);
  const { folders, links } = await entriesOf(repositories.real);
  await Promise.all([
    searchRepository(project),
    ...[...folders, ...links].map(async (name) =>
      searchRepository(
        await follow(
          repositories,
          name,
          join(repositories.path, name, BRAND.storage.projectConfigDirNames[0]),
        ),
      ),
    ),
  ]);
  return work < 0 ? undefined : linked;
}

export async function projectRunFileReadings(
  workspaceRoot: string,
  written: readonly ApprovalPathReading[],
  { isGrant, caseInsensitive }: { isGrant: boolean; caseInsensitive: boolean },
): Promise<ApprovalPathReading[]> {
  const linked = (await linkedRunFiles(workspaceRoot, caseInsensitive))?.map(
    ({ path, real }) => ({ path, segments: segmentsOf(real) }),
  );
  const inside = (
    folder: readonly string[],
    path: readonly string[],
  ): readonly string[] | undefined =>
    segmentsInside(folder, path, caseInsensitive);
  return written.flatMap(({ resolvedPath }) => {
    if (resolvedPath === undefined) return [];
    const target = segmentsOf(resolvedPath);
    const folder = isGrant ? segmentsOf(grantedFolder(resolvedPath)) : target;
    const names = new Set(
      linked?.flatMap(({ path, segments }) => {
        const below = inside(segments, target);
        if (below) {
          const named = join(path, ...below);
          return isKeptByClaude(basename(path), below, caseInsensitive)
            ? [named]
            : [path, named];
        }
        return inside(folder, segments) ? [path] : [];
      }) ?? [workspaceRoot],
    );
    const readAs = [...names].sort().slice(0, MAX_NAMES);
    if (names.size > MAX_NAMES) readAs.push(workspaceRoot);
    return readAs.map((path) => ({
      path,
      resolvedPath,
      resolvedNamePath: path,
    }));
  });
}
