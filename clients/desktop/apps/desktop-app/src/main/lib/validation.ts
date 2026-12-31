import { isAbsolute } from 'node:path';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/desktop-shared/types';
import { isValidAgentModelSlug } from '@canopy/execution-engine/types/agent-models';
import { CANOPY_CLOUD_SERVER_ID } from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  isAddressableSharedPipelineRemoteId,
  isSharedPipelineLocalId,
  parseSharedPipelineLocalId,
} from '@canopy/desktop-shared/pipelines/shared-pipeline-id';
import { validateId as validateCoreId } from '@canopy/core-runtime/node/identifiers';
export { IdentifierValidationError } from './identifier-validation-error';

const MAX_MESSAGE_ANCHOR_ID_LENGTH = 256;

export function validateId(
  value: unknown,
  label: string,
): asserts value is string {
  validateCoreId(value, label);
}

const LOCAL_AGENT_MODEL_ID_PREFIX = 'agent_model_';

export function validateAgentModelId(value: unknown, label: string): void {
  if (
    typeof value !== 'string' ||
    !value.startsWith(LOCAL_AGENT_MODEL_ID_PREFIX) ||
    !isValidAgentModelSlug(value.slice(LOCAL_AGENT_MODEL_ID_PREFIX.length))
  ) {
    throw new Error(`Invalid ${label}: must be a valid Agent model id`);
  }
}

const MCP_SERVER_REF_PREFIXES = ['custom:', 'account:'] as const;

export function validateMcpServerRefId(
  value: unknown,
  label: string,
): asserts value is string {
  if (typeof value === 'string') {
    const prefix = MCP_SERVER_REF_PREFIXES.find((candidate) =>
      value.startsWith(candidate),
    );
    if (prefix !== undefined) {
      validateId(value.slice(prefix.length), label);
      return;
    }
  }
  validateId(value, label);
}

const MEMORY_REPORT_ID_RE = /^(?:report|auto)-\d{8}T\d{6}Z(?:-[1-9]\d{0,5})?$/;

export function isMemoryReportId(value: unknown): value is string {
  return typeof value === 'string' && MEMORY_REPORT_ID_RE.test(value);
}

export function validateMessageAnchorId(
  value: unknown,
  label: string,
): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_MESSAGE_ANCHOR_ID_LENGTH
  ) {
    throw new Error(
      `${label} must be a nonempty string of at most ${String(MAX_MESSAGE_ANCHOR_ID_LENGTH)} characters.`,
    );
  }
  if (
    value.split('').some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    })
  ) {
    throw new Error(`invalid ${label}: control characters are not allowed.`);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)) {
    throw new Error(`invalid ${label}: unsafe anchor id.`);
  }
}

export function validateWorktreeChatScope(
  projectId: unknown,
  worktreeId: unknown,
): void {
  validateId(projectId, 'projectId');
  validateId(worktreeId, 'worktreeId');
}

export function validateAbsolutePath(value: string, label: string): void {
  if (!value || !isAbsolute(value)) {
    throw new Error(`Invalid ${label}: must be an absolute path`);
  }
}

export function validateOptionalRepoId(
  repoId: string | undefined,
  label: string,
): void {
  if (repoId !== undefined && repoId !== WORKSPACE_ROOT_REPO_ID) {
    validateId(repoId, label);
  }
}

export function validatePipelineDefinitionLocator(
  value: unknown,
  label: string,
): void {
  if (typeof value !== 'string' || !value) {
    throw new Error(`Invalid ${label}: must be a pipeline identifier`);
  }
  if (isSharedPipelineLocalId(value)) {
    const parsed = parseSharedPipelineLocalId(value);
    if (
      !parsed ||
      parsed.serverId !== CANOPY_CLOUD_SERVER_ID ||
      !isAddressableSharedPipelineRemoteId(parsed.remoteId)
    ) {
      throw new Error(
        `Invalid ${label}: must identify a ${CANOPY_CLOUD_SERVER_ID} shared pipeline`,
      );
    }
    return;
  }

  if (!value.startsWith('project--')) {
    validateId(value, label);
    return;
  }

  const relativePath = value.slice('project--'.length);
  // eslint-disable-next-line no-control-regex
  const hasControlCharacters = /[\u0000-\u001f\u007f]/.test(relativePath);
  if (
    relativePath.length > 512 ||
    !/\.ya?ml$/i.test(relativePath) ||
    relativePath.includes('\\') ||
    hasControlCharacters
  ) {
    throw new Error(`Invalid ${label}: must identify a YAML pipeline file`);
  }
  const segments = relativePath.split('/');
  if (
    segments.some(
      (segment) => segment === '' || segment === '.' || segment === '..',
    )
  ) {
    throw new Error(`Invalid ${label}: must identify a YAML pipeline file`);
  }
}
