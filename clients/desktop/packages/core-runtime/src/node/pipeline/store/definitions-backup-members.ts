export interface PipelineDefinitionsBackupMember {
  readonly namespaceId: string;
  readonly path: string;
  readonly kind: 'file' | 'directory';
  readonly exclude: readonly string[];
  readonly commitLast?: string;
}

export const PIPELINE_DEFINITIONS_BACKUP_MEMBERS: readonly PipelineDefinitionsBackupMember[] =
  [
    {
      namespaceId: 'pipeline_definition_replays',
      path: 'pipeline-definition-replays.json',
      kind: 'file',
      exclude: [],
    },
    {
      namespaceId: 'pipeline_data',
      path: 'pipeline-data',
      kind: 'directory',
      exclude: [],
    },
    {
      namespaceId: 'pipeline_definitions',
      path: 'pipelines',
      kind: 'directory',
      exclude: ['.project-share-links.json'],
      commitLast: 'index.json',
    },
  ];
