import { join } from 'node:path';
import type { RuntimeModule } from '@canopy/core-runtime';
import {
  createCoreIntegrationIssueTrackerModule,
  createIssueTrackerConnectionsModule,
  createIssueTrackerCredentialSaveModule,
  createIssueTrackerRegistry,
  createProjectIssueTrackerInEffect,
  type IssueTrackerConnections,
  type IssueTrackerCredentialStorage,
  type IssueTrackerInEffectLookup,
  type IssueTrackerProvider,
  type OrganizationIssueTrackerLookup,
} from '@canopy/core-runtime/node/issue-tracker';
import {
  createLinearIssueTrackerProvider,
  type CoreIntegrationLinearIssuesSearchOptions,
  type LinearReferencePreviewReader,
} from '@canopy/core-runtime/node/linear';
import type { IssueTrackerCredentialSaver } from '@canopy/core-runtime/node/vault';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  LINEAR_CREDENTIAL_WRITE_GRANT,
  LINEAR_ISSUE_TRACKER_PROVIDER_ID,
} from '@canopy/protocol/canopy-core';
import {
  readDaemonLinearCredentialPresence,
  type DaemonLinearCredentialPresenceSource,
} from './integration-linear-issues-search';

function logIgnoredLookup(error: unknown): void {
  process.stderr.write(
    `${JSON.stringify({
      level: 'warn',
      component: 'issue-tracker',
      message:
        'Used the only issue tracker because the project’s choice could not be read.',
      ...(error instanceof Error ? { error: error.message } : {}),
    })}\n`,
  );
}

export function createDaemonIssueTrackerInEffect(options: {
  readonly dataRoot: string;
  readonly readOrganizationChoice?: OrganizationIssueTrackerLookup;
}): IssueTrackerInEffectLookup {
  const manifests = createW5RecordImageReaders({
    root: () => join(options.dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).manifest();
  return createProjectIssueTrackerInEffect({
    readManifest: (projectId) => manifests.read(projectId),
    ...(options.readOrganizationChoice && {
      readOrganizationChoice: options.readOrganizationChoice,
    }),
  });
}

export function createDaemonIssueTracker(options: {
  readonly linear: {
    readonly search: CoreIntegrationLinearIssuesSearchOptions;
    readonly reader: Pick<
      LinearReferencePreviewReader,
      'readIssue' | 'readTeamKeys'
    >;
    readonly presence: DaemonLinearCredentialPresenceSource;
    readonly credentialSaver?: IssueTrackerCredentialSaver;
  };
  readonly providers?: readonly IssueTrackerProvider[];
  readonly credentialStorage?: readonly IssueTrackerCredentialStorage[];
  readonly connections?: readonly IssueTrackerConnections[];
  readonly trackerInEffect?: IssueTrackerInEffectLookup;
  readonly reportIgnoredLookup?: (error: unknown) => void;
  readonly hasTrackerChoice?: () => boolean;
}): {
  readonly queries: RuntimeModule;
  readonly credentialSave: RuntimeModule;
  readonly connections: RuntimeModule;
} {
  const { linear } = options;
  const registry = createIssueTrackerRegistry([
    createLinearIssueTrackerProvider({
      search: linear.search,
      reader: linear.reader,
      readCredentialPresence: () =>
        readDaemonLinearCredentialPresence(linear.presence),
    }),
    ...(options.providers ?? []),
  ]);
  const storage: IssueTrackerCredentialStorage[] = [
    ...(linear.credentialSaver
      ? [
          {
            providerId: LINEAR_ISSUE_TRACKER_PROVIDER_ID,
            writeGrant: LINEAR_CREDENTIAL_WRITE_GRANT,
            saver: linear.credentialSaver,
          },
        ]
      : []),
    ...(options.credentialStorage ?? []),
  ];
  return {
    queries: createCoreIntegrationIssueTrackerModule({
      registry,
      reportIgnoredLookup: options.reportIgnoredLookup ?? logIgnoredLookup,
      ...(options.hasTrackerChoice && {
        hasTrackerChoice: options.hasTrackerChoice,
      }),
      ...(options.trackerInEffect && {
        trackerInEffect: options.trackerInEffect,
      }),
    }),
    credentialSave: createIssueTrackerCredentialSaveModule({
      registry,
      storage,
    }),
    connections: createIssueTrackerConnectionsModule({
      registry,
      connections: options.connections ?? [],
    }),
  };
}
