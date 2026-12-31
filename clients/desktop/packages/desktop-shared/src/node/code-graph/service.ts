import type { CodeGraphBuildOptions } from '../../types/code-graph';
import { mkdirSync, statSync } from 'node:fs';
import { CodeGraphEngine } from '@canopy/code-graph/engine';
import {
  ensureCodeGraphDatabaseCurrent,
  withCodeGraphWriterLease,
  type AcquireCodeGraphWriterLeaseOptions,
} from '@canopy/code-graph/store/writer-lease';
import type {
  CodeGraphBuildResult,
  CodeGraphRepositoryInput,
  CodeGraphStatus,
} from '../../types/code-graph';
import {
  codeGraphWorktreeKey as keyFor,
  claimCodeGraphWorktreeGateRetire,
  getCodeGraphWorktreeGate,
} from './lifecycle';
import {
  getWorktreeCodeGraphDbPath,
  getWorktreeCodeGraphDir,
} from './worktree-paths';

let writeAdmission: (() => void) | undefined;

export function setCodeGraphWorktreeWriteAdmission(
  admit: (() => void) | undefined,
): void {
  writeAdmission = admit;
}

function admitted(
  lease: AcquireCodeGraphWriterLeaseOptions | undefined,
): AcquireCodeGraphWriterLeaseOptions | undefined {
  return writeAdmission === undefined
    ? lease
    : { ...lease, admit: writeAdmission };
}

export interface CodeGraphWorktreeDescriptor {
  workspaceId: string;
  worktreeId: string;
  repositories: readonly CodeGraphRepositoryInput[];
  resourcesDir?: string;
  worktreeRootPath?: string;
}

function fileIdentity(filePath: string): string | undefined {
  try {
    const stats = statSync(filePath, { bigint: true });
    return `${stats.dev}:${stats.ino}`;
  } catch {
    return undefined;
  }
}

export class CodeGraphWorktreeService {
  private readonly gate = getCodeGraphWorktreeGate();
  private readonly engines = this.gate.engines;
  private readonly buildQueues = this.gate.buildQueues;
  private readonly closing = this.gate.closing;
  private readonly engineFiles = this.gate.engineFiles;

  public hasGraph(workspaceId: string, worktreeId: string): boolean {
    return this.gate.hasGraph(workspaceId, worktreeId);
  }

  public async getEngine(
    descriptor: CodeGraphWorktreeDescriptor,
  ): Promise<CodeGraphEngine> {
    const key = keyFor(descriptor.workspaceId, descriptor.worktreeId);
    await ensureCodeGraphDatabaseCurrent(
      getWorktreeCodeGraphDbPath(descriptor.workspaceId, descriptor.worktreeId),
      admitted(undefined),
    );
    let inFlightClose = this.closing.get(key);
    while (inFlightClose !== undefined) {
      await inFlightClose;
      const next = this.closing.get(key);
      inFlightClose = next === inFlightClose ? undefined : next;
    }
    return this.getEngineInternal(descriptor);
  }

  public async buildOrUpdate(
    descriptor: CodeGraphWorktreeDescriptor,
    options?: CodeGraphBuildOptions,
    lease?: AcquireCodeGraphWriterLeaseOptions,
  ): Promise<CodeGraphBuildResult> {
    const key = keyFor(descriptor.workspaceId, descriptor.worktreeId);
    const inFlightClose = this.closing.get(key);
    const previousTail =
      this.buildQueues.get(key) ?? inFlightClose ?? Promise.resolve();
    const run = previousTail
      .catch(() => undefined)
      .then(async () => {
        return withCodeGraphWriterLease(
          getWorktreeCodeGraphDbPath(
            descriptor.workspaceId,
            descriptor.worktreeId,
          ),
          async () => {
            const engine = await this.getEngineForWrite(descriptor);
            return options === undefined
              ? engine.buildOrUpdate()
              : engine.buildOrUpdate(options);
          },
          admitted(lease),
        );
      });
    this.buildQueues.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  public async getStatus(
    descriptor: CodeGraphWorktreeDescriptor,
  ): Promise<CodeGraphStatus | null> {
    if (!this.hasGraph(descriptor.workspaceId, descriptor.worktreeId)) {
      return null;
    }
    const engine = await this.getEngine(descriptor);
    return engine.getStatus();
  }

  public async closeWorktree(
    workspaceId: string,
    worktreeId: string,
  ): Promise<void> {
    await this.gate.closeWorktree(workspaceId, worktreeId);
  }

  public async withWorktreeClosed<T>(
    workspaceId: string,
    worktreeId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.gate.withWorktreeClosed(workspaceId, worktreeId, operation);
  }

  public async closeAll(): Promise<void> {
    await this.gate.closeAll();
  }

  private async getEngineInternal(
    descriptor: CodeGraphWorktreeDescriptor,
  ): Promise<CodeGraphEngine> {
    const key = keyFor(descriptor.workspaceId, descriptor.worktreeId);
    const cached = this.engines.get(key);
    if (cached !== undefined) {
      return cached;
    }

    const opening = this.openEngine(descriptor);
    this.engines.set(key, opening);
    try {
      return await opening;
    } catch (error) {
      if (this.engines.get(key) === opening) {
        this.engines.delete(key);
      }
      throw error;
    }
  }

  private async getEngineForWrite(
    descriptor: CodeGraphWorktreeDescriptor,
  ): Promise<CodeGraphEngine> {
    const key = keyFor(descriptor.workspaceId, descriptor.worktreeId);
    const cached = this.engines.get(key);
    const engine = await this.getEngineInternal(descriptor);
    if (
      this.engineFiles.get(engine) ===
      fileIdentity(
        getWorktreeCodeGraphDbPath(
          descriptor.workspaceId,
          descriptor.worktreeId,
        ),
      )
    )
      return engine;
    if (this.engines.get(key) === cached) this.engines.delete(key);
    engine.close();
    return this.getEngineInternal(descriptor);
  }

  private async openEngine(
    descriptor: CodeGraphWorktreeDescriptor,
  ): Promise<CodeGraphEngine> {
    const dir = getWorktreeCodeGraphDir(
      descriptor.workspaceId,
      descriptor.worktreeId,
    );
    mkdirSync(dir, { recursive: true });
    const dbPath = getWorktreeCodeGraphDbPath(
      descriptor.workspaceId,
      descriptor.worktreeId,
    );
    const engine = await CodeGraphEngine.open({
      dbPath,
      repositories: descriptor.repositories,
      resourcesDir: descriptor.resourcesDir,
      worktreeRootPath: descriptor.worktreeRootPath,
    });
    const identity = fileIdentity(dbPath);
    if (identity !== undefined) this.engineFiles.set(engine, identity);
    return engine;
  }
}

let instance: CodeGraphWorktreeService | null = null;
const retireGateForTests = claimCodeGraphWorktreeGateRetire();

export function getCodeGraphWorktreeService(): CodeGraphWorktreeService {
  if (instance === null) {
    instance = new CodeGraphWorktreeService();
  }
  return instance;
}

export async function resetCodeGraphWorktreeServiceForTests(): Promise<void> {
  instance = null;
  await retireGateForTests();
}
