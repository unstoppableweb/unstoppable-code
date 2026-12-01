import {
  hostFileListInputSchema,
  hostFileListResultSchema,
  type HostFileListInput,
  type HostFileListResult,
} from '../../host-wire/task-chat';
import { defineHostTool, type HostToolSpec } from '../../host-tool';
import { managedFileListRoute } from '../cloud/cloud-file-list';
import { connectedFileListRoute } from '../remote/remote-file-list';

const metadata = {
  name: 'file_list',
  title: 'List files',
  description:
    'Lists files and folders for one project or task. Use a returned fileId to list a folder or read a file.',
  access: 'read',
  requiredScope: 'tasks:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  hostSupport: {
    managed: true,
    connected: true,
    action: 'Listing files',
  },
  hostFeatureGates: {
    managed: ['cloud:agents'],
    connected: ['remote:control'],
  },
  requiredHostCapability: null,
  paging: {
    kind: 'cursor',
    defaultLimit: 50,
    maxLimit: 100,
    cursorType: 'UUID',
  },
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
  input: hostFileListInputSchema,
  output: hostFileListResultSchema,
} satisfies HostToolSpec<HostFileListInput, HostFileListResult>;

const fileListSpec: HostToolSpec<HostFileListInput, HostFileListResult> = {
  ...metadata,
  ...managedFileListRoute,
  ...connectedFileListRoute,
};

export const fileList = defineHostTool(fileListSpec);
