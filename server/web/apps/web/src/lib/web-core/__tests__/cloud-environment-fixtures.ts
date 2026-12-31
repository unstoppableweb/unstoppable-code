import { randomUUID } from 'node:crypto';
import {
  encodeJiraConnections,
  type JiraConnection,
} from '@canopy/protocol/canopy-core';
import type {
  CloudEnvironmentCaller,
  CloudEnvironmentDirectory,
  CloudEnvironmentRow,
  CloudEnvironmentStore,
  CloudProjectOwner,
} from '../cloud-environments';
import type { CloudIntegrationCredentialStore } from '../cloud-integration-credentials';
import type { CloudRunSecretAuditStore } from '../cloud-run-secrets';
import type { IssuedRunnerCredential } from '../cloud-runner-credentials';
import {
  WebCoreStaleLeaseEpochError,
  type WebCoreExecutionSecretReadBatch,
  type WebCoreLeaseFence,
} from '../run-records';

export const ORG = '3f0b9a52-6c1d-4e7a-9b2f-5d8c1e4a7b30';
export const PERSONAL_PROJECT = '0c6f2d1a-8b3e-4f5a-9c7d-1e2f3a4b5c6d';
export const ORG_PROJECT = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
export const OTHER_PROJECT = '11111111-2222-4333-8444-555555555555';

export const ALICE: CloudEnvironmentCaller = {
  userId: 1,
  userExternalId: 'u-1',
};
export const BOB: CloudEnvironmentCaller = { userId: 2, userExternalId: 'u-2' };
export const CAROL: CloudEnvironmentCaller = {
  userId: 3,
  userExternalId: 'u-3',
};

export const ACME_TOKEN = 'acme-hosted-secret-6215';
export const ORG_TOKEN = 'org-hosted-secret-6215';
export const PROJECT_TOKEN = 'project-hosted-secret-6215';
export const LINEAR_KEY = 'lin_api_hosted_key_6215';
export const JIRA_TOKEN = 'mock-jira/token+6215"x';
export const JIRA_CONNECTION: JiraConnection = {
  site: 'acme.atlassian.net',
  email: 'ada@acme.example',
  token: JIRA_TOKEN,
  linkHost: null,
};
export const JIRA_KEY = encodeJiraConnections([JIRA_CONNECTION]);
export const PUBLIC_VALUE = 'public-region-eu-west';

export class MemoryEnvironmentStore implements CloudEnvironmentStore {
  readonly rows = new Map<string, CloudEnvironmentRow>();
  read(scopeKey: string): Promise<CloudEnvironmentRow | null> {
    return Promise.resolve(this.rows.get(scopeKey) ?? null);
  }
  write(
    scope: { scopeKey: string },
    expectedRevision: number,
    row: { variablesEnc: string; keyVersion: string; now: Date },
  ): Promise<CloudEnvironmentRow | null> {
    if ((this.rows.get(scope.scopeKey)?.revision ?? 0) !== expectedRevision)
      return Promise.resolve(null);
    const written: CloudEnvironmentRow = {
      scopeKey: scope.scopeKey,
      revision: expectedRevision + 1,
      variablesEnc: row.variablesEnc,
      keyVersion: row.keyVersion,
      updatedAt: row.now,
    };
    this.rows.set(scope.scopeKey, written);
    return Promise.resolve(written);
  }
  dump(): string {
    return JSON.stringify([...this.rows.values()]);
  }
}

export const directory: CloudEnvironmentDirectory = {
  organizationRole: (userId, organizationExternalId) =>
    Promise.resolve(
      organizationExternalId !== ORG
        ? null
        : userId === ALICE.userId
          ? { organizationId: 10, role: 'OWNER' as const }
          : userId === BOB.userId
            ? { organizationId: 10, role: 'MEMBER' as const }
            : null,
    ),
  projectOwner: (projectId): Promise<CloudProjectOwner | null> =>
    Promise.resolve(
      projectId === PERSONAL_PROJECT
        ? {
            cloudWorkspaceId: 20,
            ownerUserExternalId: 'u-1',
            ownerOrganizationExternalId: null,
          }
        : projectId === ORG_PROJECT
          ? {
              cloudWorkspaceId: 21,
              ownerUserExternalId: 'u-2',
              ownerOrganizationExternalId: ORG,
            }
          : null,
    ),
};

export class MemoryCredentialStore implements CloudIntegrationCredentialStore {
  readonly rows = new Map<string, { secretEnc: string; keyVersion: string }>();
  readonly transactions: unknown[] = [];
  read(userExternalId: string, kind: string) {
    return Promise.resolve(this.rows.get(`${userExternalId}:${kind}`) ?? null);
  }
  write(
    userExternalId: string,
    kind: string,
    sealed: { secretEnc: string; keyVersion: string },
    tx?: unknown,
  ) {
    this.transactions.push(tx);
    this.rows.set(`${userExternalId}:${kind}`, sealed);
    return Promise.resolve();
  }
  clear(userExternalId: string, kind: string, tx?: unknown) {
    this.transactions.push(tx);
    this.rows.delete(`${userExternalId}:${kind}`);
    return Promise.resolve();
  }
}

export class MemoryAudit implements CloudRunSecretAuditStore {
  readonly batches: Array<
    WebCoreExecutionSecretReadBatch & { fence: WebCoreLeaseFence }
  > = [];
  currentEpoch = 1;
  record(fence: WebCoreLeaseFence, batch: WebCoreExecutionSecretReadBatch) {
    if (fence.leaseEpoch !== this.currentEpoch)
      return Promise.reject(
        new WebCoreStaleLeaseEpochError(fence, 'superseded', this.currentEpoch),
      );
    this.batches.push({ ...batch, fence });
    return Promise.resolve();
  }
}

export const FENCE: WebCoreLeaseFence = {
  delegationId: '5a1f0c3e-7a4b-4c2d-9e6f-0123456789ab',
  leaseEpoch: 1,
};

export function credential(): IssuedRunnerCredential {
  return {
    credentialId: randomUUID(),
    token: `relay-token.${randomUUID()}`,
    sessionKey: 'k'.repeat(43),
    relayUrl: 'wss://pipeline-relay.example.test/v1/runner',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  };
}

export function useTestEncryptionKey(): void {
  process.env.SECRET_ENCRYPTION_KEY_V1 = Buffer.alloc(32, 7).toString('base64');
}
