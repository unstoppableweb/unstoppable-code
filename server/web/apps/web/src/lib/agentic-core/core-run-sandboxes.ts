import { z } from 'zod';

export interface CoreRunSandboxCheckoutOverride {
  readonly templateProjectId: string;
  readonly newBranch: string;
  readonly baseRef: string;
  readonly baseSha: string;
}

export type CoreRunSandboxCreateRequest = {
  readonly runId: string;
  readonly incarnationId: string;
  readonly contextAccountBillingProfileId: string;
  readonly vcpus?: 1 | 2 | 4 | 8;
  readonly runnerLayer: { readonly digest: string; readonly url: string };
} & (
  | { readonly scope: 'GLOBAL' }
  | {
      readonly scope: 'DIRECTORY';
      readonly contextAccountSandboxTemplateId: string;
      readonly projectCheckoutOverrides: readonly CoreRunSandboxCheckoutOverride[];
    }
);

export interface CoreRunGitHubCredentialsOpenRequest {
  readonly runId: string;
  readonly incarnationId: string;
  readonly repositories: readonly string[];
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

export interface CoreRunGitHubCredentials {
  readonly status: 'OPEN' | 'CLOSING' | 'CLOSED';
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

export interface CoreRunSandbox {
  readonly runId: string;
  readonly incarnationId: string;
  readonly vcpus: number;
  readonly memoryMb: number;
  readonly sandboxId: string;
  readonly status: string;
}

export interface CoreSandboxProcessStartRequest {
  readonly idempotencyKey: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly ownerType: string;
  readonly ownerId: string;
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
  readonly cause: string | null;
  readonly errorCode: string | null;
  readonly exitCode: number | null;
  readonly createdAt: string | null;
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

export interface CoreSandboxProcessPage {
  readonly processes: readonly CoreSandboxProcess[];
  readonly nextCursor: string | null;
}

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
