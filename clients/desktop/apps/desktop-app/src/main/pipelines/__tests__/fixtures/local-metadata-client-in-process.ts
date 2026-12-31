// CAN-9910 O3a-R: the kill qualification child's stand-in for main's workflow
// marker client. Main reads and writes the standalone markers over the daemon
// owner session; the child has no daemon, so the bundler sends every import of
// the client here. This module re-exports the real one and serves the read and
// the update through the daemon's service in process, as the Jest setup does
// for in-band suites (jestPipelineDefinitionsSetup.ts). Test-only.
export * from '../../pipeline-local-metadata-client';
export {
  inProcessUserPipelineMetadataRead as queryUserPipelineMetadata,
  inProcessUserPipelineMetadataUpdate as updateUserPipelineMetadata,
} from './in-process-local-metadata';
