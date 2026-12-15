import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { BRAND } from '@canopy/brand/current';
import {
  createCanopyDispatcher,
  createInProcessCanopyClient,
  type InProcessCanopyClient,
} from '@canopy/core-runtime';
import {
  createCorePipelineDefinitionHandlers,
  createPipelineDefinitionService,
} from '@canopy/core-runtime/node/pipeline';
import {
  refuseOrganizationCopies,
  RESOURCE_INSTALL_RECEIPTS_FILE_NAME,
} from '@canopy/core-runtime/node/pipeline/daemon';
import {
  PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
  PIPELINE_DEFINITION_QUERY_DEFINITIONS,
  PIPELINE_GRANTS,
} from '@canopy/protocol/canopy-core';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import {
  createStoredPipelineDefinitionPort,
  createStoredPipelineDefinitionWriter,
  localPipelineNormalizeOptions,
} from './definition-sources';

/*
 * The CLI's in-process definitions client, apart from the store ports
 * Electron main shares (CAN-9910): it alone guards organization copies here,
 * so main never loads that guard. The CLI selects it only behind a row that
 * would not admit the daemon, which no compiled row does.
 */

export type LocalPipelineDefinitionClient = InProcessCanopyClient<
  typeof PIPELINE_DEFINITION_QUERY_DEFINITIONS,
  typeof PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS
>;

const ORGANIZATION_COPY_REFUSAL = `This workflow came from an organization. Change it in the ${BRAND.displayName} app.`;

/**
 * Core pipeline definitions over the local store, in process, for a host
 * without the desktop dispatcher, such as the CLI. It serves the bundled and
 * user sources and writes the user one; project, curated and shared
 * definitions need the desktop, as do saved owners and enablement.
 */
export function createLocalPipelineDefinitionClient(input: {
  interfaceKind: 'cli' | 'test';
  /** The local data root's authority, which the desktop serves too. */
  authorityId?: string;
}): LocalPipelineDefinitionClient {
  const authorityId = input.authorityId ?? 'local-desktop';
  const service = createPipelineDefinitionService({
    ports: [createStoredPipelineDefinitionPort()],
    writer: refuseOrganizationCopies(createStoredPipelineDefinitionWriter(), {
      receiptsFile: () =>
        join(getCanopyDataDir(), RESOURCE_INSTALL_RECEIPTS_FILE_NAME),
      refusal: ORGANIZATION_COPY_REFUSAL,
    }),
    normalizeOptions: localPipelineNormalizeOptions,
  });
  const handlers = createCorePipelineDefinitionHandlers({
    authorityId,
    load: () => Promise.resolve(service),
  });
  const dispatcher = createCanopyDispatcher({
    profile: 'core',
    definitions: {
      queries: PIPELINE_DEFINITION_QUERY_DEFINITIONS,
      instructions: PIPELINE_DEFINITION_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: handlers.queries,
      instructions: handlers.instructions,
      streams: {},
    },
  });
  return createInProcessCanopyClient(dispatcher, {
    principalId: 'local-user',
    clientInstanceId: randomUUID(),
    authorityId,
    interfaceKind: input.interfaceKind,
    grants: [PIPELINE_GRANTS.read, PIPELINE_GRANTS.write],
  });
}
