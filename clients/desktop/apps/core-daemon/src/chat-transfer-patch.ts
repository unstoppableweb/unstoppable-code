import { lstat, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { isWindowsDeviceName } from '@canopy/core-runtime/node/identifiers';
import {
  WORKER_GIT_PATCH_MAX_CHARS,
  isSafeWorkerGitRelativePath,
} from '@canopy/protocol/canopy-core';
import { transferRefusal } from './chat-transfer-archive';
import { fitsLargePatch } from './chat-transfer-large-patch';

export const LINK_MODE = '120000';
type Kind = 'file' | 'link' | 'submodule';
interface Section {
  readonly index: number;
  readonly text: string;
  readonly from: string;
  readonly path: string;
  readonly fromKey: string;
  readonly pathKey: string;
  readonly creates: boolean;
  readonly deleted: boolean;
  readonly removes: boolean;
  readonly kind?: Kind;
  readonly target?: string;
  readonly unsupported: boolean;
}
type Unit = readonly Section[];
export interface PatchPlan {
  readonly restored: readonly Unit[];
  readonly leftOut: readonly string[];
  readonly whole?: 'unreadable' | 'tooLarge';
}

const unsafePath = (): Error =>
  transferRefusal('The session contains an unsafe patch path.');
class UnreadablePatchError extends Error {}
const unreadable = (): Error => new UnreadablePatchError();

const keyOf = (path: string): string =>
  path
    .split('/')
    .map(
      (part) =>
        part
          .replace(/\p{Default_Ignorable_Code_Point}/gu, '')
          .normalize('NFKD')
          .toLowerCase()
          .toUpperCase()
          .toLowerCase()
          .normalize('NFKD')
          .replace(/\//g, ':') || ':',
    )
    .join('/');
function* foldersOf(path: string): Generator<string> {
  for (let end = path.indexOf('/'); end > 0; end = path.indexOf('/', end + 1))
    yield path.slice(0, end);
}

const MAX_FOLDERS = 100;
const depthOf = (path: string): number => path.split('/').length - 1;
const tooDeep = (path: string): boolean => depthOf(path) > MAX_FOLDERS;

export interface PatchBudget {
  left: number;
}
const MAX_CHECKED = 400_000_000;
const FILE_COST = 1000;
const LINE_COST = 20;
export const patchBudget = (): PatchBudget => ({ left: MAX_CHECKED });
class OverBudgetError extends Error {}
function spend(budget: PatchBudget, characters: number): void {
  budget.left -= characters;
  if (budget.left < 0) throw new OverBudgetError();
}
function spendOnName(budget: PatchBudget, path: string): string {
  const key = keyOf(path);
  const folders = Math.min(depthOf(path), MAX_FOLDERS);
  spend(budget, FILE_COST + key.length * (folders + 1));
  return key;
}

function checkPath(path: string): void {
  const shown = path.replace(/\p{Default_Ignorable_Code_Point}/gu, '');
  if (
    !isSafeWorkerGitRelativePath(shown) ||
    path.length > 4096 ||
    /(?:^|[\\/])\.git[ .]*:/i.test(shown) ||
    (onWindows() && /\\|^[A-Za-z]:/.test(shown))
  )
    throw unsafePath();
}
const hasControl = (text: string): boolean =>
  Array.from(text).some((char) => char.charCodeAt(0) < 32 || char === '\x7f');
const onWindows = (): boolean => hostPlatformOperatingSystem() === 'win32';
const hasShortName = (path: string): boolean =>
  /(?:^|\/)[^/.]{1,6}~\d{1,6}(?:\.[^/.]{0,3})?(?:\/|$)/.test(path);
const windowsRefuses = (path: string): boolean =>
  hasShortName(path) ||
  /[<>:"|?*]/.test(path) ||
  hasControl(path) ||
  path
    .split('/')
    .some((part) => isWindowsDeviceName(part) || /[ .]$/.test(part));

const ESCAPES: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  '\\': 92,
};
const MAX_QUOTED = 4096 * 12 + 2;
function unquoted(raw: string): Buffer | undefined {
  if (raw.length > MAX_QUOTED) return undefined;
  if (!/^"(?:[^"\\]|\\(?:[abtnvfr"\\]|[0-3][0-7]{2}))*"$/.test(raw))
    return undefined;
  return Buffer.from(
    Buffer.from(raw.slice(1, -1))
      .toString('latin1')
      .replace(/\\([0-7]{3}|.)/g, (_match, code: string) =>
        String.fromCharCode(ESCAPES[code] ?? Number.parseInt(code, 8)),
      ),
    'latin1',
  );
}
function readName(raw: string): { path: string; exact: boolean } {
  if (!raw.startsWith('"')) {
    if (/["\\]/.test(raw) || hasControl(raw)) throw unreadable();
    checkPath(raw);
    return { path: raw, exact: true };
  }
  const bytes = unquoted(raw);
  if (!bytes) throw unreadable();
  const path = bytes.toString('utf8');
  checkPath(path);
  return { path, exact: Buffer.from(path).equals(bytes) };
}

const PREFIX = /^"?[abciow12]\/./;
function withoutPrefix(name: string): string {
  if (!PREFIX.test(name)) throw unreadable();
  return name.startsWith('"') ? '"' + name.slice(3) : name.slice(2);
}

const NO_NEWLINE = '\n';

function kindOf(mode: string | undefined): Kind | undefined {
  if (mode === undefined) return undefined;
  if (mode === LINK_MODE) return 'link';
  return mode === '160000' ? 'submodule' : 'file';
}

const MODE = '(100644|100755|120000|160000)';
const HEADER = {
  file: /^diff --git (.+)$/s,
  created: new RegExp(`^new file mode ${MODE}$`),
  deleted: new RegExp(`^deleted file mode ${MODE}$`),
  oldMode: /^old mode 100(?:644|755)$/,
  newMode: /^new mode (100644|100755)$/,
  similarity: /^(?:dis)?similarity index \d{1,3}%$/,
  from: /^(rename|copy) from (.+)$/s,
  to: /^(rename|copy) to (.+)$/s,
  index: new RegExp(`^index [0-9a-f]{4,64}\\.\\.[0-9a-f]{4,64}(?: ${MODE})?$`),
  binary: /^GIT binary patch$/,
  binaryHunk: /^(?:literal|delta) \d+$/,
  binaryRow: /^[A-Za-z](?:[0-9A-Za-z!#$%&()*+;<=>?@^_`{|}~-]{5}){1,13}$/,
  before: /^--- (.+)$/s,
  after: /^\+\+\+ (.+)$/s,
  hunk: /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/,
  hunkLine: /^(?:[ +-]|$)/,
  noNewline: /^\\ No newline at end of file$/,
  empty: /^$/,
  submodule:
    /^Submodule (.+) (?:[0-9a-f]{4,64}\.{2,3}[0-9a-f]{4,64}(?::| \(rewind\):| \((?:new submodule|submodule deleted|commits not present)\))|contains (?:untracked|modified) content)$/s,
  submoduleCommit: /^ {2}[<>] /,
} as const;

function readSections(patch: string, budget: PatchBudget): Section[] {
  let start = 0;
  let end = -1;
  let line: string | undefined;
  const advance = (): void => {
    start = end + 1;
    if (start >= patch.length) {
      line = undefined;
      return;
    }
    end = patch.indexOf('\n', start);
    if (end < 0) end = patch.length;
    line = patch.slice(start, end);
  };
  const next = (pattern: RegExp): RegExpExecArray | null => {
    const match = line === undefined ? null : pattern.exec(line);
    if (match) advance();
    return match;
  };
  const ended = (): boolean => line === undefined;
  advance();

  const binaryHunk = (): boolean => {
    if (!next(HEADER.binaryHunk)) return false;
    let rows = 0;
    while (next(HEADER.binaryRow)) rows++;
    if (!rows || !next(HEADER.empty)) throw unreadable();
    return true;
  };
  const textHunk = (kept: string[]): boolean => {
    const header = next(HEADER.hunk);
    if (!header) return false;
    let removed = Number(header[1] ?? 1);
    let added = Number(header[2] ?? 1);
    let inNew = false;
    const marker = (): void => {
      if (next(HEADER.noNewline) && inNew) kept.push(NO_NEWLINE);
    };
    while (removed || added) {
      const text = next(HEADER.hunkLine)?.input;
      if (text === undefined) throw unreadable();
      if (!text.startsWith('+')) removed--;
      if (!text.startsWith('-')) added--;
      if (removed < 0 || added < 0) throw unreadable();
      inNew = !text.startsWith('-');
      if (inNew && kept.length < 3) kept.push(text.slice(1));
      marker();
    }
    return true;
  };

  const sections: Section[] = [];
  while (!ended()) {
    if (next(HEADER.empty)) continue;
    const first = start;
    const submodule = next(HEADER.submodule);
    if (submodule) {
      const path = submodule[1] ?? '';
      checkPath(path);
      while (next(HEADER.submoduleCommit));
      const key = spendOnName(budget, path);
      sections.push({
        index: sections.length,
        text: patch.slice(first, ended() ? patch.length : start),
        from: path,
        path,
        fromKey: key,
        pathKey: key,
        creates: false,
        deleted: submodule[0].endsWith(' (submodule deleted)'),
        removes: false,
        kind: 'submodule',
        unsupported: false,
      });
      continue;
    }
    const names = next(HEADER.file)?.[1];
    if (names === undefined) throw unreadable();
    const created = next(HEADER.created);
    const deleted = created ? null : next(HEADER.deleted);
    const changed = !created && !deleted && next(HEADER.oldMode);
    const mode = changed ? next(HEADER.newMode) : null;
    if (changed && !mode) throw unreadable();
    next(HEADER.similarity);
    const from = next(HEADER.from);
    const to = from ? next(HEADER.to) : null;
    if (from && (to?.[1] !== from[1] || created || deleted)) throw unreadable();

    const middle = (names.length - 1) / 2;
    const split = from
      ? (from[2] ?? '').length + 2
      : Number.isInteger(middle)
        ? middle
        : 0;
    if (names[split] !== ' ') throw unreadable();
    const [oldGiven, newGiven] = [
      names.slice(0, split),
      names.slice(split + 1),
    ];
    const oldRaw = withoutPrefix(oldGiven);
    const newRaw = withoutPrefix(newGiven);
    if (oldGiven.replace('"', '')[0] === newGiven.replace('"', '')[0])
      throw unreadable();
    if (from ? oldRaw !== from[2] || newRaw !== to?.[2] : oldRaw !== newRaw)
      throw unreadable();
    const oldName = readName(oldRaw);
    const newName = readName(newRaw);

    const indexed = next(HEADER.index);
    const kind = kindOf(
      created?.[1] ?? deleted?.[1] ?? mode?.[1] ?? indexed?.[1],
    );
    const kept: string[] = [];
    if (next(HEADER.binary)) {
      if (!binaryHunk()) throw unreadable();
      binaryHunk();
    } else {
      const before = next(HEADER.before)?.[1];
      if (before !== undefined) {
        const after = next(HEADER.after)?.[1];
        const same = (given: string, raw: string, none: boolean): boolean => {
          const name = given.replace(/\t$/, '');
          return none ? name === '/dev/null' : withoutPrefix(name) === raw;
        };
        if (
          after === undefined ||
          !same(before, oldRaw, created !== null) ||
          !same(after, newRaw, deleted !== null) ||
          !textHunk(kept)
        )
          throw unreadable();
        let more = true;
        while (more) more = textHunk(kept);
      }
    }
    const text = ended()
      ? patch.slice(first).replace(/[^\n]$/, '$&\n')
      : patch.slice(first, start);
    const pathKey = spendOnName(budget, newName.path);
    sections.push({
      index: sections.length,
      text,
      from: oldName.path,
      path: newName.path,
      fromKey: from ? spendOnName(budget, oldName.path) : pathKey,
      pathKey,
      creates: created !== null,
      deleted: deleted !== null,
      removes: deleted !== null || from?.[1] === 'rename',
      ...(kind && { kind }),
      ...(kept.length === 2 && kept[1] === NO_NEWLINE && { target: kept[0] }),
      unsupported: !oldName.exact || !newName.exact || text.includes('\0'),
    });
  }
  if (!sections.length) throw unreadable();
  return sections;
}

const COLOUR = new RegExp(String.fromCharCode(27) + '\\[[0-9;:]*[A-Za-z]', 'g');
const NAMING =
  /^(diff --git|---|\+\+\+|rename from|rename to|copy from|copy to) (.+)$/s;
const ONE_LETTER = /^("?)[A-Za-z0-9]\//;
function headerNames(names: string): string[] {
  if (names.length > 2 * MAX_QUOTED + 5) throw unsafePath();
  const middle = (names.length - 1) / 2;
  if (names[middle] === ' ') {
    const halves = [names.slice(0, middle), names.slice(middle + 1)];
    const [first, second] = halves.map((name) =>
      name.replace(ONE_LETTER, '$1'),
    );
    if (first === second) return halves;
  }
  return names.match(/"(?:[^"\\]|\\.)*"|[^ ]+/gs) ?? [];
}
function checkUnreadable(patch: string, budget: PatchBudget): void {
  for (let start = 0; start < patch.length;) {
    spend(budget, LINE_COST);
    const found = patch.indexOf('\n', start);
    const end = found < 0 ? patch.length : found;
    const line = patch.slice(start, end).replace(COLOUR, '').replace(/\r$/, '');
    start = end + 1;
    const match = NAMING.exec(line);
    if (!match) continue;
    const [what, rest] = [match[1] ?? '', match[2] ?? ''];
    const names =
      what === 'diff --git'
        ? headerNames(rest)
        : [/^[-+]/.test(what) ? rest.replace(/\t.*$/s, '') : rest];
    for (const raw of names) {
      spend(budget, FILE_COST);
      const name = unquoted(raw)?.toString('utf8') ?? raw;
      if (name === '/dev/null') continue;
      for (const path of [name, name.replace(ONE_LETTER, '$1')])
        if (path.trim()) checkPath(path);
    }
  }
}

function unitsOf(sections: readonly Section[]): Unit[] {
  const parents = sections.map((_section, index) => index);
  const rootOf = (index: number): number => {
    let at = index;
    for (;;) {
      const parent = parents[at] ?? at;
      if (parent === at) return at;
      parents[at] = parents[parent] ?? parent;
      at = parent;
    }
  };
  const owners = new Map<string, number>();
  const unite = (index: number, key: string): void => {
    const owner = owners.get(key);
    if (owner === undefined) return;
    const [a, b] = [rootOf(owner), rootOf(index)];
    parents[Math.max(a, b)] = Math.min(a, b);
  };
  for (const { index, fromKey, pathKey } of sections)
    for (const key of new Set([fromKey, pathKey])) {
      unite(index, key);
      owners.set(key, index);
    }
  for (const { index, fromKey, pathKey } of sections)
    for (const key of new Set([fromKey, pathKey]))
      for (const folder of foldersOf(key)) unite(index, folder);
  const units = new Map<number, Section[]>();
  for (const section of sections) {
    const root = rootOf(section.index);
    const unit = units.get(root);
    if (unit) unit.push(section);
    else units.set(root, [section]);
  }
  return [...units.values()];
}

function linkSteps(
  { path, pathKey, target }: Section,
  budget: PatchBudget,
): { path: string; key: string }[] | undefined {
  if (
    !target ||
    target.length > 4096 ||
    tooDeep(target) ||
    /^\/|[\\:]/.test(target) ||
    hasControl(target) ||
    (onWindows() && hasShortName(target))
  )
    return undefined;
  const keys = keyOf(target).split('/');
  const parts = target.split('/');
  spend(
    budget,
    parts.length * (pathKey.length + keys.reduce((n, k) => n + k.length, 0)),
  );
  const at = path.split('/').slice(0, -1);
  const keysAt = pathKey.split('/').slice(0, -1);
  const steps: { path: string; key: string }[] = [];
  for (const [index, part] of parts.entries()) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (at.pop() === undefined) return undefined;
      keysAt.pop();
      continue;
    }
    try {
      checkPath(part);
    } catch {
      return undefined;
    }
    at.push(part);
    keysAt.push(keys[index] ?? '');
    const step = at.join('/');
    if (step.length > 4096) return undefined;
    steps.push({ path: step, key: keysAt.join('/') });
  }
  return steps;
}

const writtenLinks = (sections: readonly Section[]): Set<string> =>
  new Set(
    sections
      .filter(({ kind, deleted }) => kind === 'link' && !deleted)
      .map(({ pathKey }) => pathKey),
  );
function safeSteps(
  section: Section,
  links: ReadonlySet<string>,
  budget: PatchBudget,
): string[] | undefined {
  if (section.kind !== 'link' || section.deleted) return [];
  if (/(?:^|\/)\.gitmodules$/i.test(section.path)) return undefined;
  const steps = linkSteps(section, budget);
  return steps?.some(({ key }) => links.has(key))
    ? undefined
    : steps?.map(({ path }) => path);
}
const namesOf = (unit: Unit): string[] => [
  ...new Set(unit.map(({ path }) => path)),
];

const sizeOf = (unit: Unit): number =>
  unit.reduce((sum, { text }) => sum + text.length, 0);
const isLarge = (unit: Unit): boolean =>
  sizeOf(unit) > WORKER_GIT_PATCH_MAX_CHARS;
const isTooLarge = (unit: Unit): boolean =>
  isLarge(unit) &&
  (unit.length > 1 ||
    unit.some(({ kind, text }) => kind === 'link' || !fitsLargePatch(text)));

const nothing = (whole: PatchPlan['whole']): PatchPlan => ({
  restored: [],
  leftOut: [],
  whole,
});

export function planPatch(patch: string, budget: PatchBudget): PatchPlan {
  const half = budget.left / 2;
  const share = { left: half };
  try {
    return planWithin(patch, share);
  } catch (error) {
    if (error instanceof OverBudgetError) return nothing('tooLarge');
    if (!(error instanceof UnreadablePatchError)) throw error;
    try {
      checkUnreadable(patch, share);
    } catch (refusal) {
      if (!(refusal instanceof OverBudgetError)) throw refusal;
    }
    return nothing('unreadable');
  } finally {
    budget.left -= half - Math.max(share.left, 0);
  }
}
function writesTwice(unit: Unit): boolean {
  const written = unit.filter(({ deleted }) => !deleted);
  return new Set(written.map(({ path }) => path)).size < written.length;
}

function planWithin(patch: string, budget: PatchBudget): PatchPlan {
  spend(budget, patch.length * 2);
  const every = readSections(patch, budget);
  const deep = ({ from, path }: Section): boolean =>
    tooDeep(from) || tooDeep(path);
  const leftOut = [...new Set(every.filter(deep).map(({ path }) => path))];
  const sections = every.filter((section) => !deep(section));
  const kept = sections.filter(({ deleted }) => !deleted);
  const written = new Set(
    kept.filter(({ kind }) => kind !== 'submodule').map(({ path }) => path),
  );
  for (const { path } of kept)
    for (const folder of foldersOf(path))
      if (written.has(folder)) throw unsafePath();
  const folded = new Set(kept.map(({ pathKey }) => pathKey));
  const clashes = ({ deleted, pathKey }: Section): boolean =>
    !deleted &&
    Array.from(foldersOf(pathKey)).some((folder) => folded.has(folder));

  const windows = onWindows();
  const links = writtenLinks(sections);
  const restored: Unit[] = [];
  for (const unit of unitsOf(sections)) {
    if (
      isTooLarge(unit) ||
      writesTwice(unit) ||
      unit.some(
        (section) =>
          section.unsupported ||
          section.kind === 'submodule' ||
          clashes(section) ||
          (windows && windowsRefuses(section.path)) ||
          !safeSteps(section, links, budget),
      )
    )
      for (const name of namesOf(unit)) leftOut.push(name);
    else restored.push(unit);
  }
  return { restored, leftOut };
}

function stepsWithin(
  ...given: Parameters<typeof safeSteps>
): string[] | undefined {
  try {
    return given[2].left < 0 ? undefined : safeSteps(...given);
  } catch (error) {
    if (error instanceof OverBudgetError) return undefined;
    throw error;
  }
}

type Entry = 'link' | 'other' | undefined;
async function entryAt(path: string): Promise<Entry> {
  try {
    return (await lstat(path)).isSymbolicLink() ? 'link' : 'other';
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? error.code
        : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ENAMETOOLONG')
      return undefined;
    throw unsafePath();
  }
}

type ReadIndexModes = (
  paths: readonly string[],
) => Promise<ReadonlyMap<string, string> | undefined>;

export async function planForCheckout(
  { restored }: PatchPlan,
  checkout: string,
  readIndexModes: ReadIndexModes,
): Promise<PatchPlan> {
  const known = new Map<string, Promise<Entry>>();
  const entry = (path: string): Promise<Entry> => {
    let answer = known.get(path);
    if (!answer) {
      answer = entryAt(join(checkout, path));
      known.set(path, answer);
    }
    return answer;
  };
  const isLink = async (path: string): Promise<boolean> =>
    (await entry(path)) === 'link';
  const offDisk = new Set<string>();
  for (const { creates, from } of restored.flat())
    if (!creates && !(await entry(from))) offDisk.add(from);
  const sources = offDisk.size ? await readIndexModes([...offDisk]) : undefined;
  const unknownSource = ({ creates, deleted, from }: Section): boolean => {
    if (creates || !offDisk.has(from)) return false;
    const mode = sources?.get(from);
    return mode === undefined || (mode === LINK_MODE && !deleted);
  };
  const removed = new Set(
    restored
      .flat()
      .filter(({ removes }) => removes)
      .map(({ from }) => from),
  );
  const units: Unit[] = [];
  const leftOut: string[] = [];
  for (const unit of restored) {
    const resolved: Section[] = [];
    for (const section of unit) {
      for (const name of new Set([section.from, section.path]))
        for (const folder of foldersOf(name))
          if (!removed.has(folder) && (await isLink(folder)))
            throw unsafePath();
      if (section.kind || !(await isLink(section.from))) {
        resolved.push(section);
        continue;
      }
      const edited = /^(?:@@ |GIT binary patch$)/m.test(section.text);
      const target = edited
        ? section.target
        : await readlink(join(checkout, section.from));
      resolved.push({ ...section, kind: 'link', target });
    }
    if (unit.some(unknownSource))
      for (const name of namesOf(unit)) leftOut.push(name);
    else units.push(resolved);
  }
  const links = writtenLinks(units.flat());
  const budget = patchBudget();
  const checked: { unit: Unit; safe: boolean; hidden: string[] }[] = [];
  for (const unit of units) {
    let safe = true;
    const hidden: string[] = [];
    for (const section of unit) {
      const steps = stepsWithin(section, links, budget);
      if (!steps) safe = false;
      for (const step of steps ?? []) {
        const found = await entry(step);
        if (found === 'link') safe = false;
        if (!found) hidden.push(step);
      }
    }
    checked.push({ unit, safe, hidden });
  }
  const steps = [...new Set(checked.flatMap(({ hidden }) => hidden))];
  const targets = steps.length ? await readIndexModes(steps) : undefined;
  const kept: Unit[] = [];
  for (const { unit, safe, hidden } of checked) {
    if (
      safe &&
      hidden.every((step) => targets && targets.get(step) !== LINK_MODE)
    )
      kept.push(unit);
    else for (const name of namesOf(unit)) leftOut.push(name);
  }
  return { restored: kept, leftOut };
}

export interface PatchGroup {
  readonly patch: string;
  readonly large: boolean;
}

export function patchGroups({ restored }: PatchPlan): PatchGroup[] {
  let group: Section[] = [];
  const groups = [group];
  const large: PatchGroup[] = [];
  let size = 0;
  for (const unit of restored) {
    if (isLarge(unit)) {
      for (const { text } of unit) large.push({ patch: text, large: true });
      continue;
    }
    const more = sizeOf(unit);
    if (size + more > WORKER_GIT_PATCH_MAX_CHARS) {
      group = [];
      groups.push(group);
      size = 0;
    }
    for (const section of unit) group.push(section);
    size += more;
  }
  return groups
    .filter((sections) => sections.length > 0)
    .map((sections) => ({
      patch: sections
        .sort((a, b) => a.index - b.index)
        .map(({ text }) => text)
        .join(''),
      large: false,
    }))
    .concat(large);
}

export function leftOutWarning(
  repo: string,
  { leftOut: files, whole }: PatchPlan,
): string | undefined {
  const name = repo.slice(0, 512);
  if (whole === 'tooLarge')
    return `The uncommitted changes in "${name}" are more than an import can check, so all of them are left out.`;
  if (whole)
    return `The uncommitted changes in "${name}" can't be read, so all of them are left out.`;
  if (!files.length) return undefined;
  let text = `Some uncommitted changes in "${name}" can't be imported and are left out: `;
  for (const [index, file] of files.entries()) {
    const next =
      (index ? ', ' : '') +
      JSON.stringify(file.length > 512 ? file.slice(0, 512) + '…' : file);
    if (text.length + next.length > 1900)
      return `${text} and ${files.length - index} more.`;
    text += next;
  }
  return text + '.';
}
