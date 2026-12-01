// ---------------------------------------------------------------------------
// Core's run sandboxes and supervised processes, as Canopy web sends and
// reads them (agentic-core REG-3145 `docs/run-sandboxes.md` and REG-3144
// `docs/sandbox-terminal.md`, Supervised processes). The cloud run
// supervisor (CAN-6619, CP-19) is the only caller.
// ---------------------------------------------------------------------------

import { z } from 'zod';

/** One template project of a `DIRECTORY` run sandbox, pinned to a commit. */
export interface CoreRunSandboxCheckoutOverride {
  readonly templateProjectId: string;
  /** The branch the checkout starts at `baseSha`. */
  readonly newBranch: string;
  readonly baseRef: string;
  /** A full 40-character commit SHA. */
  readonly baseSha: string;
}

/** `POST /context-accounts/:accountId/run-sandboxes`. */
export type CoreRunSandboxCreateRequest = {
  /** Letters, digits, `.`, `_`, `-`; up to 128 characters. */
  readonly runId: string;
  readonly incarnationId: string;
  readonly contextAccountBillingProfileId: string;
  readonly vcpus?: 1 | 2 | 4 | 8;
  /** The gzipped runner bundle; Core checks the digest before unpacking. */
  readonly runnerLayer: { readonly digest: string; readonly url: string };
} & (
  | { readonly scope: 'GLOBAL' }
  | {
      /** A project template's checkout (CAN-6672). */
      readonly scope: 'DIRECTORY';
      readonly contextAccountSandboxTemplateId: string;
      /** Every template project, each pinned; 1 to 16. */
      readonly projectCheckoutOverrides: readonly CoreRunSandboxCheckoutOverride[];
    }
);

/**
 * `POST .../run-sandboxes/:sandboxId/github-credentials` (REG-3149): opens
 * the run's GitHub credential window on its own run sandbox, or (CAN-6739)
 * on the worktree sandbox its runner works in.
 */
export interface CoreRunGitHubCredentialsOpenRequest {
  /** The run sandbox's own run and incarnation, or the worktree run's. */
  readonly runId: string;
  readonly incarnationId: string;
  /** 1 to 16 `owner/name`, all of one GitHub App installation. */
  readonly repositories: readonly string[];
  /**
   * On a worktree sandbox only: the runner process's owner, as its start
   * names it. Core closes the window once no process of it is live.
   */
  readonly processOwner?: {
    readonly ownerType: string;
    readonly ownerId: string;
  };
}

const runGitHubCredentialsSchema = z.object({
  status: z.enum(['OPEN', 'CLOSING', 'CLOSED']),
  installed: z.boolean(),
  environment: z.record(z.string(), z.string()),
});

/**
 * The window, reduced to what the supervisor reads. Never a token:
 * `environment` is a placeholder `GH_TOKEN` and the no-prompt switches, for
 * the run's processes.
 */
export interface CoreRunGitHubCredentials {
  readonly status: 'OPEN' | 'CLOSING' | 'CLOSED';
  /**
   * Whether the window's current token is installed on the sandbox: an
   * OPEN window answered before its egress transform is in place is not.
   */
  readonly installed: boolean;
  readonly environment: Readonly<Record<string, string>>;
}

const runSandboxSchema = z.object({
  runId: z.string(),
  incarnationId: z.string(),
  vcpus: z.number().int().positive(),
  memoryMb: z.number().int().positive(),
  sandbox: z.object({ id: z.string().min(1), status: z.string() }),
});

/** Core's answer to a run sandbox create (202), reduced to what we read. */
export interface CoreRunSandbox {
  readonly runId: string;
  readonly incarnationId: string;
  readonly vcpus: number;
  readonly memoryMb: number;
  readonly sandboxId: string;
  readonly status: string;
}

/** `POST .../sandboxes/:sandboxId/processes`. */
export interface CoreSandboxProcessStartRequest {
  /** The same key returns the first process, never a second. */
  readonly idempotencyKey: string;
  readonly command: string;
  /** Reach the daemon only; never stored. Must not carry credentials. */
  readonly args?: readonly string[];
  readonly cwd?: string;
  /** Reach the daemon only; never stored, logged or returned. */
  readonly env?: Readonly<Record<string, string>>;
  readonly ownerType: string;
  readonly ownerId: string;
  /** 3 to 30 minutes; Core renews the RUN lease with it every tick. */
  readonly leaseTtlMs?: number;
}

const processSchema = z.object({
  id: z.string().min(1),
  sandboxId: z.string(),
  state: z.enum([
    'STARTING',
    'RUNNING',
    'STOPPING',
    'EXITED',
    'LOST',
    'FAILED',
  ]),
  deadlineWarnedAt: z.string().nullable(),
  createdAt: z.string().optional(),
  ownerType: z.string().optional(),
  ownerId: z.string().optional(),
  outcome: z
    .object({
      code: z.number().int().nullable().optional(),
      cause: z.string().nullable().optional(),
      lost: z.boolean().optional(),
      errorCode: z.string().nullable().optional(),
    })
    .passthrough()
    .nullable(),
});

/** A supervised process record, reduced to what the supervisor reads. */
export interface CoreSandboxProcess {
  readonly processId: string;
  readonly sandboxId: string;
  readonly state:
    | 'STARTING'
    | 'RUNNING'
    | 'STOPPING'
    | 'EXITED'
    | 'LOST'
    | 'FAILED';
  readonly deadlineWarned: boolean;
  /** Who ended it: Core's outcome cause, null while it runs. */
  readonly cause: string | null;
  readonly errorCode: string | null;
  /** The exit code it ended with; null while it runs or for a signal. */
  readonly exitCode: number | null;
  /** When Core recorded its start, as Core states it; null when absent. */
  readonly createdAt: string | null;
  /** Who started it, as its start named it (`canopy_cloud_run`, the run). */
  readonly ownerType?: string;
  readonly ownerId?: string;
}

type Parsed<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issue: string };

export function parseCoreRunSandbox(value: unknown): Parsed<CoreRunSandbox> {
  const result = runSandboxSchema.safeParse(value);
  if (!result.success) return { ok: false, issue: result.error.message };
  const body = result.data;
  return {
    ok: true,
    value: {
      runId: body.runId,
      incarnationId: body.incarnationId,
      vcpus: body.vcpus,
      memoryMb: body.memoryMb,
      sandboxId: body.sandbox.id,
      status: body.sandbox.status,
    },
  };
}

export function parseCoreRunGitHubCredentials(
  value: unknown,
): Parsed<CoreRunGitHubCredentials> {
  const result = runGitHubCredentialsSchema.safeParse(value);
  if (!result.success) return { ok: false, issue: result.error.message };
  return {
    ok: true,
    value: {
      status: result.data.status,
      installed: result.data.installed,
      environment: result.data.environment,
    },
  };
}

export function parseCoreSandboxProcess(
  value: unknown,
): Parsed<CoreSandboxProcess> {
  const result = processSchema.safeParse(value);
  if (!result.success) return { ok: false, issue: result.error.message };
  const body = result.data;
  return {
    ok: true,
    value: {
      processId: body.id,
      sandboxId: body.sandboxId,
      state: body.state,
      deadlineWarned: body.deadlineWarnedAt !== null,
      cause: body.outcome?.cause ?? null,
      errorCode: body.outcome?.errorCode ?? null,
      exitCode: body.outcome?.code ?? null,
      createdAt: body.createdAt ?? null,
      ...(body.ownerType === undefined ? {} : { ownerType: body.ownerType }),
      ...(body.ownerId === undefined ? {} : { ownerId: body.ownerId }),
    },
  };
}

/** One page of a sandbox's processes, newest first. */
export interface CoreSandboxProcessPage {
  readonly processes: readonly CoreSandboxProcess[];
  /** The next page's cursor; null on the last page. */
  readonly nextCursor: string | null;
}

/** `GET .../sandboxes/:sandboxId/processes`: one page, newest first. */
export function parseCoreSandboxProcessPage(
  value: unknown,
): Parsed<CoreSandboxProcessPage> {
  const page = z
    .object({
      processes: z.array(z.unknown()),
      nextCursor: z.string().min(1).nullable().optional(),
    })
    .safeParse(value);
  if (!page.success) return { ok: false, issue: page.error.message };
  const processes: CoreSandboxProcess[] = [];
  for (const entry of page.data.processes) {
    const parsed = parseCoreSandboxProcess(entry);
    if (!parsed.ok) return parsed;
    processes.push(parsed.value);
  }
  return {
    ok: true,
    value: { processes, nextCursor: page.data.nextCursor ?? null },
  };
}
