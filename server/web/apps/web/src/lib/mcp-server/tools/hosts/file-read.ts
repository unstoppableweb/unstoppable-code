import {
  hostFileReadInputSchema,
  hostFileReadResultSchema,
  type HostFileReadInput,
  type HostFileReadResult,
} from '../../host-wire/task-chat';
import { defineHostTool, type HostToolSpec } from '../../host-tool';
import { managedFileReadRoute } from '../cloud/cloud-file-read';
import { connectedFileReadRoute } from '../remote/remote-file-read';

const metadata = {
  name: 'file_read',
  title: 'Read a file',
  description:
    'Reads text content from a file. Send a fileId from file_list. Binary files are not returned, and content is limited to maxBytes.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Reading files',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: ['remote:control'],
  },
  requiredHostCapability: null,
  paging: null,
  confirmation: null,
  markers: {
    defaultOff: true,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: true,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/__tests__/tasks-tools-golden.test.ts',
    testCase: 'lists exactly the callable phase 05 Tasks tools',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: hostFileReadInputSchema,
  output: hostFileReadResultSchema,
} satisfies HostToolSpec<HostFileReadInput, HostFileReadResult>;

const fileReadSpec: HostToolSpec<HostFileReadInput, HostFileReadResult> = {
  ...metadata,
  ...managedFileReadRoute,
  ...connectedFileReadRoute,
};

export const fileRead = defineHostTool(fileReadSpec);
