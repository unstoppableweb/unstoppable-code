export type FolderIdentity = string;

export type ConfirmedFolders = Map<string, FolderIdentity>;

export function folderIdentityOf(stats: {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
}): FolderIdentity {
  return `${stats.dev}:${stats.ino}:${stats.birthtimeNs}`;
}

export interface FolderChainPorts {
  readonly mkdir: (folder: string) => Promise<unknown>;
  readonly identity: (folder: string) => Promise<FolderIdentity>;
  readonly dirname: (path: string) => string;
  readonly flush: (folder: string) => Promise<unknown>;
}

export interface FolderChainOptions {
  readonly dataRoot: string;
  readonly confirmed: ConfirmedFolders;
}

function folderChain(
  target: string,
  dataRoot: string,
  dirname: (path: string) => string,
): string[] {
  const chain: string[] = [];
  for (let folder = target; ; folder = dirname(folder)) {
    chain.push(folder);
    if (folder === dataRoot) return chain;
    if (dirname(folder) === folder) {
      throw new TypeError('A durable folder must be inside the data root');
    }
  }
}

export async function ensureFolderChainDurable(
  targets: readonly string[],
  ports: FolderChainPorts,
  options: FolderChainOptions,
): Promise<void> {
  const { dataRoot, confirmed } = options;
  const anchor = ports.dirname(dataRoot);
  if (anchor === dataRoot) {
    throw new TypeError('The data root must have a parent folder');
  }
  const folders = new Set(
    targets.flatMap((target) => folderChain(target, dataRoot, ports.dirname)),
  );
  folders.delete(dataRoot);
  folders.add(dataRoot);
  for (const target of Array.from(new Set(targets))) await ports.mkdir(target);

  const pending = new Map<string, Array<[string, FolderIdentity]>>();
  for (const folder of Array.from(folders)) {
    const identity = await ports.identity(folder);
    if (confirmed.get(folder) === identity) continue;
    const holder = ports.dirname(folder);
    const entries = pending.get(holder) ?? [];
    entries.push([folder, identity]);
    pending.set(holder, entries);
  }
  for (const [holder, entries] of Array.from(pending)) {
    await ports.flush(holder);
    for (const [folder, identity] of entries) confirmed.set(folder, identity);
  }
}
