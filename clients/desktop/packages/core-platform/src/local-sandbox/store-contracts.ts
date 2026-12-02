import { isAbsolute } from 'node:path';
import {
  CoreWorkspaceRecordsWorkspaceIdSchema,
  CoreWorkspaceRecordsWorktreeIdSchema,
} from '@canopy/core-runtime/node/w5/record-image-repositories';

export type SandboxAccessEntry =
  | { kind: 'host'; host: string }
  | {
      kind: 'read-path' | 'protected-exception' | 'protected-extra';
      path: string;
    };

export interface SandboxEnvironment {
  id: string;
  revision: number;
  worktreeIds: string[];
  roots: { path: string; access: 'rw' | 'ro'; git?: 'admin-ro' }[];
  entries: SandboxAccessEntry[];
}

export type SandboxOwner =
  | {
      kind: 'worktree' | 'chat' | 'job';
      projectId: string;
      worktreeId: string;
      worktreeCreatedAt: string;
      ownerId: string;
    }
  | { kind: 'global-job'; ownerId: string };

export interface SandboxBinding {
  environmentId: string;
  revision: number;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sandboxId(value: unknown): value is string {
  return (
    typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value)
  );
}

function revision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function sandboxProjectId(value: unknown): value is string {
  return CoreWorkspaceRecordsWorkspaceIdSchema.safeParse(value).success;
}

function worktreeId(value: unknown): boolean {
  return CoreWorkspaceRecordsWorktreeIdSchema.safeParse(value).success;
}

function nonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function absolutePath(value: unknown): value is string {
  return (
    typeof value === 'string' && isAbsolute(value) && !value.includes('\0')
  );
}

export function sandboxEntry(value: unknown): value is SandboxAccessEntry {
  if (!record(value) || Object.keys(value).length !== 2) return false;
  if (value.kind === 'host')
    return (
      typeof value.host === 'string' &&
      value.host.length <= 253 &&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i.test(
        value.host,
      )
    );
  return (
    (value.kind === 'read-path' ||
      value.kind === 'protected-exception' ||
      value.kind === 'protected-extra') &&
    absolutePath(value.path)
  );
}

function sandboxRoot(
  value: unknown,
): value is SandboxEnvironment['roots'][number] {
  return (
    record(value) &&
    Object.keys(value).every(
      (key) => key === 'path' || key === 'access' || key === 'git',
    ) &&
    absolutePath(value.path) &&
    (value.access === 'rw' || value.access === 'ro') &&
    (value.git === undefined || value.git === 'admin-ro')
  );
}

export function sandboxEnvironment(
  value: unknown,
): value is SandboxEnvironment {
  return (
    record(value) &&
    Object.keys(value).length === 5 &&
    sandboxId(value.id) &&
    revision(value.revision) &&
    Array.isArray(value.worktreeIds) &&
    value.worktreeIds.length <= 1 &&
    value.worktreeIds.every(worktreeId) &&
    Array.isArray(value.roots) &&
    value.roots.length > 0 &&
    value.roots.every(sandboxRoot) &&
    Array.isArray(value.entries) &&
    value.entries.every(sandboxEntry)
  );
}

export function sandboxOwner(value: unknown): value is SandboxOwner {
  if (!record(value) || !nonemptyString(value.ownerId)) return false;
  if (value.kind === 'global-job') return Object.keys(value).length === 2;
  return (
    Object.keys(value).length === 5 &&
    (value.kind === 'worktree' ||
      value.kind === 'chat' ||
      value.kind === 'job') &&
    sandboxProjectId(value.projectId) &&
    worktreeId(value.worktreeId) &&
    (value.kind !== 'worktree' || worktreeId(value.ownerId)) &&
    nonemptyString(value.worktreeCreatedAt)
  );
}

function sandboxBinding(value: unknown): value is SandboxBinding {
  return (
    record(value) &&
    Object.keys(value).length === 2 &&
    sandboxId(value.environmentId) &&
    revision(value.revision)
  );
}

export function sandboxBindings(
  value: unknown,
): value is { version: 1; bindings: Record<string, SandboxBinding> } {
  return (
    record(value) &&
    Object.keys(value).length === 2 &&
    value.version === 1 &&
    record(value.bindings) &&
    Object.values(value.bindings).every(sandboxBinding)
  );
}

export function sandboxAccessList(
  value: unknown,
): value is { version: 1; entries: SandboxAccessEntry[] } {
  return (
    record(value) &&
    Object.keys(value).length === 2 &&
    value.version === 1 &&
    Array.isArray(value.entries) &&
    value.entries.every(sandboxEntry)
  );
}
