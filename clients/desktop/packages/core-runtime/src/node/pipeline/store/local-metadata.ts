import { isStorageOutcomeUnknownError } from '../../../storage';

export interface PipelineLocalMetadataFileStat {
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

export interface PipelineLocalMetadataEnvironment {
  readonly location: () => string;
  readonly stat: () => PipelineLocalMetadataFileStat;
  readonly readText: () => string;
  readonly install: (data: string) => void;
  readonly warn: (message: string) => void;
}

export interface PipelineLocalMetadataCodec<Entry extends object> {
  readonly normalizeEntry: (value: unknown) => Entry;
  readonly userPipelineKey: (pipelineId: string) => string;
}

export interface PipelineLocalMetadataFile<Entry extends object> {
  version: 1;
  entries: Record<string, Entry>;
  unreadable?: true;
}

export type PipelineLocalMetadataWriteOutcome =
  | 'written'
  | 'unreadable'
  | 'failed'
  | 'unflushed';

export interface PipelineLocalMetadataStore<Entry extends object> {
  readonly read: () => PipelineLocalMetadataFile<Entry>;
  readonly write: (
    file: PipelineLocalMetadataFile<Entry>,
  ) => PipelineLocalMetadataWriteOutcome;
  readonly isReadable: () => boolean;
  readonly updateUserPipelineReported: (
    pipelineId: string,
    update: (entry: Entry) => Entry,
  ) => PipelineLocalMetadataWriteOutcome;
  readonly deleteUserPipeline: (pipelineId: string) => void;
  readonly userPipelineKey: (pipelineId: string) => string;
}

export function isInstalledWorkflowEntry(entry: object | undefined): boolean {
  return (
    entry !== undefined &&
    (Reflect.get(entry, 'workflowInstallRevision') !== undefined ||
      Reflect.get(entry, 'installedCopy') === true)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function statKey(stat: PipelineLocalMetadataFileStat): string {
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}

export function createPipelineLocalMetadataStore<Entry extends object>(
  environment: PipelineLocalMetadataEnvironment,
  codec: PipelineLocalMetadataCodec<Entry>,
): PipelineLocalMetadataStore<Entry> {
  let cached:
    | {
        readonly location: string;
        readonly key: string;
        readonly file: PipelineLocalMetadataFile<Entry>;
      }
    | undefined;

  const copyOf = (
    file: PipelineLocalMetadataFile<Entry>,
  ): PipelineLocalMetadataFile<Entry> => ({
    ...file,
    entries: { ...file.entries },
  });

  const remember = (
    location: string,
    file: PipelineLocalMetadataFile<Entry>,
    beforeRead?: string,
  ): void => {
    try {
      const key = statKey(environment.stat());
      cached =
        beforeRead === undefined || beforeRead === key
          ? { location, key, file: copyOf(file) }
          : undefined;
    } catch {
      cached = undefined;
    }
  };

  const parse = (): PipelineLocalMetadataFile<Entry> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(environment.readText());
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return { version: 1, entries: {} };
      environment.warn('Failed to parse metadata file; using empty defaults.');
      return { version: 1, entries: {}, unreadable: true };
    }
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      !isRecord(parsed.entries)
    ) {
      environment.warn(
        'Unsupported metadata file version or shape; using empty defaults.',
      );
      return { version: 1, entries: {}, unreadable: true };
    }
    const entries: Record<string, Entry> = {};
    for (const [key, raw] of Object.entries(parsed.entries)) {
      const entry = codec.normalizeEntry(raw);
      if (Object.keys(entry).length > 0) entries[key] = entry;
    }
    return { version: 1, entries };
  };

  const read = (): PipelineLocalMetadataFile<Entry> => {
    const location = environment.location();
    let key: string | undefined;
    try {
      key = statKey(environment.stat());
      if (cached?.location === location && cached.key === key)
        return copyOf(cached.file);
    } catch {}
    const file = parse();
    if (file.unreadable || key === undefined) cached = undefined;
    else remember(location, file, key);
    return file;
  };

  const install = (
    file: PipelineLocalMetadataFile<Entry>,
  ): PipelineLocalMetadataWriteOutcome => {
    if (file.unreadable) {
      environment.warn('Metadata file is unreadable; leaving it unchanged.');
      return 'unreadable';
    }
    const entries: Record<string, Entry> = {};
    for (const [key, entry] of Object.entries(file.entries)) {
      if (Object.keys(entry).length > 0) entries[key] = entry;
    }
    const location = environment.location();
    try {
      environment.install(
        `${JSON.stringify({ version: 1, entries }, null, 2)}\n`,
      );
      remember(location, { version: 1, entries });
      return 'written';
    } catch (error) {
      if (isStorageOutcomeUnknownError(error)) {
        cached = undefined;
        environment.warn(
          'Metadata file installed, but its folder flush failed.',
        );
        return 'unflushed';
      }
      environment.warn(
        `Failed to write metadata file: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 'failed';
    }
  };

  const updateUserPipelineReported = (
    pipelineId: string,
    update: (entry: Entry) => Entry,
  ): PipelineLocalMetadataWriteOutcome => {
    const file = read();
    const key = codec.userPipelineKey(pipelineId);
    file.entries[key] = update({ ...file.entries[key] });
    return install(file);
  };

  return {
    read,
    write: install,
    isReadable: () => read().unreadable !== true,
    updateUserPipelineReported,
    deleteUserPipeline: (pipelineId) => {
      const file = read();
      const key = codec.userPipelineKey(pipelineId);
      if (!file.entries[key]) return;
      delete file.entries[key];
      install(file);
    },
    userPipelineKey: codec.userPipelineKey,
  };
}
