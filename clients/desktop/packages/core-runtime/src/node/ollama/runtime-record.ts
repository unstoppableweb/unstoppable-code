import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface OllamaRecordedProcess {
  readonly pid: number;
  readonly startIdentity: string;
}

export interface OllamaRuntimeState {
  readonly version: 1;
  readonly servers: readonly (OllamaRecordedProcess & {
    readonly port: number;
  })[];
  readonly install: {
    readonly tempDir: string;
    readonly swapId: string;
    readonly installer: OllamaRecordedProcess | null;
    readonly target: string | null;
  } | null;
  readonly unfinished: {
    readonly path: string;
    readonly fingerprint: string;
  } | null;
}

const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function invalid(): never {
  throw new Error('The Ollama runtime record is not valid.');
}

function fieldsOf(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return invalid();
  return Object.fromEntries(Object.entries(value));
}

function textOf(value: unknown): string {
  return typeof value === 'string' && value.length > 0 ? value : invalid();
}

function numberOf(value: unknown, min: number, max: number): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
    ? value
    : invalid();
}

function orNull<T>(value: unknown, parse: (value: unknown) => T): T | null {
  return value === null ? null : parse(value);
}

function processOf(value: unknown): OllamaRecordedProcess {
  const { pid, startIdentity } = fieldsOf(value);
  return {
    pid: numberOf(pid, 2, 0x7fffffff),
    startIdentity: textOf(startIdentity),
  };
}

function parseState(value: unknown): OllamaRuntimeState {
  const { version, servers, install, unfinished } = fieldsOf(value);
  if (version !== 1 || !Array.isArray(servers)) return invalid();
  return {
    version,
    servers: servers.map((server: unknown) => ({
      ...processOf(server),
      port: numberOf(fieldsOf(server).port, 1, 65_535),
    })),
    install: orNull(install, (found) => {
      const { tempDir, swapId, installer, target } = fieldsOf(found);
      const id = textOf(swapId);
      return {
        tempDir: textOf(tempDir),
        swapId: UUID.test(id) ? id : invalid(),
        installer: orNull(installer, processOf),
        target: orNull(target, textOf),
      };
    }),
    unfinished: orNull(unfinished, (found) => {
      const { path, fingerprint } = fieldsOf(found);
      return { path: textOf(path), fingerprint: textOf(fingerprint) };
    }),
  };
}

const EMPTY: OllamaRuntimeState = {
  version: 1,
  servers: [],
  install: null,
  unfinished: null,
};

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

export class OllamaRuntimeRecord {
  private state: OllamaRuntimeState | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly filePath: () => string,
    private readonly logWarn: (
      message: string,
      details?: Record<string, unknown>,
    ) => void,
  ) {}

  read(): Promise<OllamaRuntimeState> {
    return this.enqueue(() => this.load());
  }

  update(
    change: (state: OllamaRuntimeState) => OllamaRuntimeState,
  ): Promise<void> {
    return this.enqueue(async () => {
      const next = change(await this.load());
      this.state = next;
      try {
        await this.save(next);
      } catch (error) {
        this.warn('The Ollama runtime record could not be saved.', error);
      }
    });
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async load(): Promise<OllamaRuntimeState> {
    if (this.state) return this.state;
    let state = EMPTY;
    try {
      state = parseState(JSON.parse(await readFile(this.filePath(), 'utf8')));
    } catch (error) {
      if (!isMissing(error))
        this.warn('The Ollama runtime record could not be read.', error);
    }
    this.state = state;
    return state;
  }

  private async save(state: OllamaRuntimeState): Promise<void> {
    const file = this.filePath();
    if (!state.servers.length && !state.install && !state.unfinished) {
      await rm(file, { force: true });
      return;
    }
    const temporary = `${file}.${randomUUID()}.tmp`;
    await mkdir(dirname(file), { recursive: true });
    try {
      await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
      await rename(temporary, file);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  private warn(message: string, error: unknown): void {
    this.logWarn(message, {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
