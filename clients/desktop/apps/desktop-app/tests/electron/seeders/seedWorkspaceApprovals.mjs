import { mkdtempSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJson } from './fsHelpers.mjs';

export function createApprovalTestDataDir(prefix) {
  return realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function seedWorkspaceApprovals(options) {
  const { userDataDir, workspaceId, rules = [], defaultMode } = options ?? {};

  if (!userDataDir) {
    throw new Error('seedWorkspaceApprovals requires userDataDir');
  }
  if (!workspaceId) {
    throw new Error('seedWorkspaceApprovals requires workspaceId');
  }

  const file = {
    version: 1,
    rules,
    ...(defaultMode ? { defaultMode } : {}),
  };

  const filePath = path.join(
    userDataDir,
    'workspaces',
    workspaceId,
    'approvals.json',
  );

  writeJson(filePath, file);
  return { filePath, file };
}

export function buildApprovalRule(options) {
  const {
    behavior,
    target,
    id = `seeded-rule-${behavior}-${target.kind}`,
    origin = 'settings',
    createdAt = '2026-04-10T12:00:00.000Z',
  } = options ?? {};

  if (behavior !== 'allow' && behavior !== 'deny') {
    throw new Error('buildApprovalRule requires behavior "allow" or "deny"');
  }
  if (!target || typeof target !== 'object') {
    throw new Error('buildApprovalRule requires a target');
  }

  return { id, behavior, target, createdAt, origin };
}
