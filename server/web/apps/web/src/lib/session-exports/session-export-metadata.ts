import type {
  SessionExportRepoApiItem,
  SessionExportUploadMetadata,
} from './session-export-api';

export const MAX_BUNDLE_SIZE_BYTES = 32 * 1024 * 1024;

const MAX_REPOS = 100;
const MAX_INT_32 = 2_147_483_647;
const CONTENT_HASH_PATTERN = /^[0-9a-f]{64}$/;
const METADATA_FIELDS = new Set([
  'title',
  'workspaceName',
  'workspaceType',
  'manifestVersion',
  'appVersion',
  'sourceChatId',
  'claudeSessionId',
  'codexThreadId',
  'repos',
  'contentHash',
]);
const REPO_FIELDS = new Set(['name', 'branchName', 'remoteUrl']);

export class SessionExportParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionExportParseError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertKnownFields(
  value: Record<string, unknown>,
  allowedFields: ReadonlySet<string>,
  label: string,
) {
  const unknownField = Object.keys(value).find(
    (field) => !allowedFields.has(field),
  );

  if (unknownField) {
    throw new SessionExportParseError(
      `${label} contains unsupported field: ${unknownField}`,
    );
  }
}

function parseRequiredString(
  value: unknown,
  fieldName: string,
  maxLength: number,
): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new SessionExportParseError(`${fieldName} is required`);
  }

  if (value.length > maxLength) {
    throw new SessionExportParseError(
      `${fieldName} must be at most ${maxLength} characters`,
    );
  }

  return value.trim();
}

function parseOptionalString(
  record: Record<string, unknown>,
  fieldName: string,
  maxLength: number,
): string | undefined {
  if (!(fieldName in record)) {
    return undefined;
  }

  const value = record[fieldName];

  if (typeof value !== 'string' || !value.trim()) {
    throw new SessionExportParseError(
      `${fieldName} must be a non-empty string when provided`,
    );
  }

  if (value.length > maxLength) {
    throw new SessionExportParseError(
      `${fieldName} must be at most ${maxLength} characters`,
    );
  }

  return value.trim();
}

function parseRepo(value: unknown, index: number): SessionExportRepoApiItem {
  const fieldPrefix = `repos[${index}]`;

  if (!isRecord(value)) {
    throw new SessionExportParseError(`${fieldPrefix} must be an object`);
  }

  assertKnownFields(value, REPO_FIELDS, fieldPrefix);

  return {
    name: parseRequiredString(value.name, `${fieldPrefix}.name`, 256),
    branchName: parseRequiredString(
      value.branchName,
      `${fieldPrefix}.branchName`,
      256,
    ),
    ...(value.remoteUrl === undefined
      ? {}
      : {
          remoteUrl: parseRequiredString(
            value.remoteUrl,
            `${fieldPrefix}.remoteUrl`,
            2_048,
          ),
        }),
  };
}

function parseRepos(value: unknown): SessionExportRepoApiItem[] {
  if (!Array.isArray(value)) {
    throw new SessionExportParseError('repos must be an array');
  }

  if (value.length > MAX_REPOS) {
    throw new SessionExportParseError(
      `repos must contain at most ${MAX_REPOS} entries`,
    );
  }

  return value.map(parseRepo);
}

export function parseSessionExportMetadata(
  value: unknown,
): SessionExportUploadMetadata {
  if (!isRecord(value)) {
    throw new SessionExportParseError('metadata must be an object');
  }

  assertKnownFields(value, METADATA_FIELDS, 'metadata');

  if (
    !Number.isInteger(value.manifestVersion) ||
    (value.manifestVersion as number) < 1 ||
    (value.manifestVersion as number) > MAX_INT_32
  ) {
    throw new SessionExportParseError(
      `manifestVersion must be an integer between 1 and ${MAX_INT_32}`,
    );
  }

  if (
    typeof value.contentHash !== 'string' ||
    !CONTENT_HASH_PATTERN.test(value.contentHash)
  ) {
    throw new SessionExportParseError(
      'contentHash must be a lowercase 64-character SHA-256 hash',
    );
  }

  return {
    title: parseRequiredString(value.title, 'title', 256),
    workspaceName: parseRequiredString(
      value.workspaceName,
      'workspaceName',
      256,
    ),
    workspaceType: parseRequiredString(
      value.workspaceType,
      'workspaceType',
      64,
    ),
    manifestVersion: value.manifestVersion as number,
    appVersion: parseRequiredString(value.appVersion, 'appVersion', 64),
    sourceChatId: parseRequiredString(value.sourceChatId, 'sourceChatId', 128),
    claudeSessionId: parseOptionalString(value, 'claudeSessionId', 128),
    codexThreadId: parseOptionalString(value, 'codexThreadId', 128),
    repos: parseRepos(value.repos),
    contentHash: value.contentHash,
  };
}
