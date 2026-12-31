// The daemon's `core.pipeline.definition.*` composition (CAN-5092 S1b). A
// separate subpath, so hosts that only use the definition service never load
// the runtime graph module or the daemon's host.
export {
  CORE_PIPELINE_DEFINITION_CALLER_GRANTS,
  CORE_PIPELINE_DEFINITION_OPERATIONS,
  CORE_PIPELINE_DEFINITION_OWNER_GRANTS,
  createCorePipelineDefinitionModule,
  createDaemonDefinitionSidecarWriter,
  createDaemonPipelineDefinitionHost,
  DAEMON_PIPELINE_DEFINITION_DEFINITIONS,
  type DaemonDefinitionSidecarOptions,
  type DaemonPipelineDefinitionHostOptions,
  type DaemonPipelineDefinitionSources,
  type DaemonPipelineDefinitionSourcesLoader,
  type DaemonPipelineDefinitionWriter,
} from './daemon-definitions';
export { saveCreatedPipelineLink } from './created-share-link';
export { isDaemonPipelineDefinitionOwner } from './core-pipeline-definitions';
export {
  createPipelineLocalMetadataFence,
  createPipelineLocalMetadataService,
  type PipelineLocalMetadataFence,
} from './daemon-local-metadata-service';
// The organization copies guard and the package install ledger read are the
// daemon's and the CLI's own in-process client's, never Electron main's, so
// they stay off the shared barrel main loads (CAN-9910).
export {
  refuseOrganizationCopies,
  RESOURCE_INSTALL_RECEIPTS_FILE_NAME,
  type OrganizationCopyGuardOptions,
} from './organization-copies';
