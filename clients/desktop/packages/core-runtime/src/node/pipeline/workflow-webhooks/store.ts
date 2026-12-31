import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  workflowWebhookBindingConfigSchema,
  workflowWebhookManifestSchema,
  workflowWebhookOutputMappingSchema,
  type WorkflowWebhookBindingConfig,
  type WorkflowWebhookManifest,
  type WorkflowWebhookOutputMapping,
} from '@canopy/protocol/workflow-webhooks';

/**
 * The computer's workflow webhook records: each binding's approved
 * configuration (fixed input values included, which never leave this
 * computer), its approved revision, and one admission per webhook request.
 *
 * One JSON document, written whole and atomically by the host. A document
 * this build can't read is quarantined and the store starts empty, which
 * refuses every binding (fail closed: a lost grant is re-approved, never
 * guessed). A readable document with an entry this build can't read keeps
 * every other entry: the bad one is dropped (that binding is refused) and
 * the original is quarantined for diagnosis. A document from a newer build
 * is left alone and every call is refused, so an older build never
 * rewrites a newer grant.
 */

export const WORKFLOW_WEBHOOK_STORE_VERSION = 1;

/**
 * Settled admissions are forgotten this long after they settle: a day past
 * the hosted service's 7-day request tombstones, after which nothing asks.
 */
export const WORKFLOW_WEBHOOK_ADMISSION_RETENTION_MS = 8 * 24 * 60 * 60_000;

/**
 * Settled admissions kept per binding, newest first. Replay and a late
 * status read need only recent ones, and the whole document is rewritten
 * on every change, so this bounds its size for a busy binding.
 */
export const WORKFLOW_WEBHOOK_SETTLED_ADMISSIONS_KEPT = 200;

/** Publication keys kept per binding, newest last. */
const PUBLICATION_KEYS_KEPT = 20;

export interface WorkflowWebhookStoredBinding {
  readonly bindingId: string;
  readonly config: WorkflowWebhookBindingConfig;
  /** The approved configuration revision a start must name. */
  readonly revision: string;
  /** The workflow definition revision the person reviewed. */
  readonly definitionRevision: string;
  readonly enabled: boolean;
  /** Publications this binding completed; a replay returns its revision. */
  readonly publicationKeys: readonly string[];
  /** What the hosted service was given for this revision. */
  readonly manifest: WorkflowWebhookManifest;
  readonly display: {
    readonly workflowName: string;
    readonly destination: string;
  };
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * One request's admission. Written before the workflow starts, so a request
 * with no admission never started here. `starting` means the start may or
 * may not have happened; the next start with the same run ID finds out.
 */
export interface WorkflowWebhookAdmission {
  readonly runId: string;
  readonly bindingId: string;
  readonly revision: string;
  readonly executionId: string;
  readonly state: 'starting' | 'started' | 'settled';
  /** The results mapping of the revision the request was admitted under. */
  readonly outputs: WorkflowWebhookOutputMapping;
  readonly projectId: string | null;
  readonly worktreeId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly settledAt: string | null;
}

export interface WorkflowWebhookDocument {
  readonly version: typeof WORKFLOW_WEBHOOK_STORE_VERSION;
  readonly revision: number;
  readonly savedAt: string;
  readonly bindings: Readonly<Record<string, WorkflowWebhookStoredBinding>>;
  readonly admissions: Readonly<Record<string, WorkflowWebhookAdmission>>;
}

export interface WorkflowWebhookStoreFiles {
  /** The document's path, from the host's canonical path helper. */
  path(): string;
  writeFileAtomically(path: string, text: string): Promise<void>;
  /** Moves a damaged document aside, keeping a bounded set of copies. */
  quarantine(path: string): Promise<void>;
}

/** Thrown while the document comes from a newer build. */
export class WorkflowWebhookStoreNewerError extends Error {
  constructor(readonly version: number) {
    super('Workflow webhook records were written by a newer version.');
    this.name = 'WorkflowWebhookStoreNewerError';
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function nullableText(value: unknown): value is string | null {
  return value === null || text(value);
}

function readBinding(
  bindingId: string,
  value: unknown,
): WorkflowWebhookStoredBinding | null {
  if (!record(value) || value.bindingId !== bindingId) return null;
  const config = workflowWebhookBindingConfigSchema.safeParse(value.config);
  const manifest = workflowWebhookManifestSchema.safeParse(value.manifest);
  const display = record(value.display) ? value.display : null;
  if (
    !config.success ||
    !manifest.success ||
    display === null ||
    typeof display.workflowName !== 'string' ||
    typeof display.destination !== 'string' ||
    !text(value.revision) ||
    !text(value.definitionRevision) ||
    typeof value.enabled !== 'boolean' ||
    !Array.isArray(value.publicationKeys) ||
    !value.publicationKeys.every(text) ||
    !text(value.createdAt) ||
    !text(value.updatedAt)
  )
    return null;
  return {
    bindingId,
    config: config.data,
    revision: value.revision,
    definitionRevision: value.definitionRevision,
    enabled: value.enabled,
    publicationKeys: value.publicationKeys,
    manifest: manifest.data,
    display: {
      workflowName: display.workflowName,
      destination: display.destination,
    },
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

function readAdmission(
  runId: string,
  value: unknown,
): WorkflowWebhookAdmission | null {
  if (!record(value) || value.runId !== runId) return null;
  const outputs = workflowWebhookOutputMappingSchema.safeParse(value.outputs);
  if (
    !outputs.success ||
    !text(value.bindingId) ||
    !text(value.revision) ||
    !text(value.executionId) ||
    (value.state !== 'starting' &&
      value.state !== 'started' &&
      value.state !== 'settled') ||
    !nullableText(value.projectId) ||
    !nullableText(value.worktreeId) ||
    !text(value.createdAt) ||
    !text(value.updatedAt) ||
    !nullableText(value.settledAt)
  )
    return null;
  return {
    runId,
    bindingId: value.bindingId,
    revision: value.revision,
    executionId: value.executionId,
    state: value.state,
    outputs: outputs.data,
    projectId: value.projectId,
    worktreeId: value.worktreeId,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    settledAt: value.settledAt,
  };
}

type Parsed =
  | { readonly status: 'ok'; readonly document: WorkflowWebhookDocument }
  /** Readable, with entries that weren't: those are left out. */
  | { readonly status: 'repaired'; readonly document: WorkflowWebhookDocument }
  | { readonly status: 'damaged' }
  | { readonly status: 'newer'; readonly version: number };

function parseDocument(raw: string): Parsed {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { status: 'damaged' };
  }
  if (!record(value)) return { status: 'damaged' };
  if (
    typeof value.version === 'number' &&
    value.version > WORKFLOW_WEBHOOK_STORE_VERSION
  )
    return { status: 'newer', version: value.version };
  if (
    value.version !== WORKFLOW_WEBHOOK_STORE_VERSION ||
    typeof value.revision !== 'number' ||
    !Number.isInteger(value.revision) ||
    value.revision < 0 ||
    !text(value.savedAt) ||
    !record(value.bindings) ||
    !record(value.admissions)
  )
    return { status: 'damaged' };
  let repaired = false;
  const bindings: Record<string, WorkflowWebhookStoredBinding> = {};
  for (const [bindingId, entry] of Object.entries(value.bindings)) {
    const binding = readBinding(bindingId, entry);
    if (binding === null) repaired = true;
    else bindings[bindingId] = binding;
  }
  const admissions: Record<string, WorkflowWebhookAdmission> = {};
  for (const [runId, entry] of Object.entries(value.admissions)) {
    const admission = readAdmission(runId, entry);
    if (admission === null) repaired = true;
    else admissions[runId] = admission;
  }
  return {
    status: repaired ? 'repaired' : 'ok',
    document: {
      version: WORKFLOW_WEBHOOK_STORE_VERSION,
      revision: value.revision,
      savedAt: value.savedAt,
      bindings,
      admissions,
    },
  };
}

function emptyDocument(now: string): WorkflowWebhookDocument {
  return {
    version: WORKFLOW_WEBHOOK_STORE_VERSION,
    revision: 0,
    savedAt: now,
    bindings: {},
    admissions: {},
  };
}

/** A mutable draft of the document, applied whole or not at all. */
export interface WorkflowWebhookDraft {
  bindings: Record<string, WorkflowWebhookStoredBinding>;
  admissions: Record<string, WorkflowWebhookAdmission>;
}

/** Keeps the newest publication keys a binding completed. */
export function withPublicationKey(
  keys: readonly string[],
  key: string,
): readonly string[] {
  if (keys.includes(key)) return keys;
  return [...keys, key].slice(-PUBLICATION_KEYS_KEPT);
}

/**
 * The store. Every change runs through {@link update}, one at a time, and is
 * written before the call resolves; a caller acts on a change only after its
 * write landed (an admission is durable before the workflow starts).
 */
export class WorkflowWebhookStore {
  private queue: Promise<unknown> = Promise.resolve();
  /**
   * The document as last read or written. This store is the file's only
   * writer, so a status poll reuses it instead of reading and parsing the
   * whole file again.
   */
  private cached: WorkflowWebhookDocument | null = null;

  constructor(
    private readonly files: WorkflowWebhookStoreFiles,
    private readonly now: () => Date,
  ) {}

  private async load(): Promise<WorkflowWebhookDocument> {
    if (this.cached !== null) return this.cached;
    const path = this.files.path();
    let raw: string;
    try {
      raw = await readFile(path, 'utf8');
    } catch (error) {
      if (record(error) && error.code === 'ENOENT')
        return emptyDocument(this.now().toISOString());
      throw error;
    }
    const parsed = parseDocument(raw);
    if (parsed.status === 'ok') {
      this.cached = parsed.document;
      return parsed.document;
    }
    if (parsed.status === 'repaired') {
      // Keep the original for diagnosis, and the readable rest in place.
      await this.files.quarantine(path);
      await mkdir(dirname(path), { recursive: true });
      await this.files.writeFileAtomically(
        path,
        JSON.stringify(parsed.document),
      );
      this.cached = parsed.document;
      return parsed.document;
    }
    if (parsed.status === 'newer')
      throw new WorkflowWebhookStoreNewerError(parsed.version);
    await this.files.quarantine(path);
    return emptyDocument(this.now().toISOString());
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** The current document, after any change in flight. */
  read(): Promise<WorkflowWebhookDocument> {
    return this.serialize(() => this.load());
  }

  /**
   * Applies `change` to a draft and writes the result. `change` returns the
   * value to resolve with and whether anything changed; an unchanged draft
   * writes nothing. Settled admissions past retention are pruned on write.
   */
  update<T>(
    change: (draft: WorkflowWebhookDraft) => {
      readonly value: T;
      readonly changed: boolean;
    },
  ): Promise<T> {
    return this.serialize(async () => {
      const current = await this.load();
      const draft: WorkflowWebhookDraft = {
        bindings: { ...current.bindings },
        admissions: { ...current.admissions },
      };
      const { value, changed } = change(draft);
      if (!changed) return value;
      const now = this.now();
      const horizon = now.getTime() - WORKFLOW_WEBHOOK_ADMISSION_RETENTION_MS;
      const settledByBinding = new Map<string, WorkflowWebhookAdmission[]>();
      for (const [runId, admission] of Object.entries(draft.admissions)) {
        if (admission.settledAt === null) continue;
        if (Date.parse(admission.settledAt) < horizon) {
          delete draft.admissions[runId];
          continue;
        }
        const list = settledByBinding.get(admission.bindingId) ?? [];
        list.push(admission);
        settledByBinding.set(admission.bindingId, list);
      }
      for (const list of settledByBinding.values())
        if (list.length > WORKFLOW_WEBHOOK_SETTLED_ADMISSIONS_KEPT)
          for (const admission of list
            .sort((a, b) =>
              (b.settledAt ?? '').localeCompare(a.settledAt ?? ''),
            )
            .slice(WORKFLOW_WEBHOOK_SETTLED_ADMISSIONS_KEPT))
            delete draft.admissions[admission.runId];
      const next: WorkflowWebhookDocument = {
        version: WORKFLOW_WEBHOOK_STORE_VERSION,
        revision: current.revision + 1,
        savedAt: now.toISOString(),
        bindings: draft.bindings,
        admissions: draft.admissions,
      };
      const path = this.files.path();
      await mkdir(dirname(path), { recursive: true });
      await this.files.writeFileAtomically(path, JSON.stringify(next));
      this.cached = next;
      return value;
    });
  }
}
