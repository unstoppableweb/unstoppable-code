import { z } from 'zod';
import {
  projectCreateInputSchema as portableProjectCreateInputSchema,
  projectCreateResultSchema as portableProjectCreateResultSchema,
  projectGetResultSchema as portableProjectGetResultSchema,
  projectPageSchema as portableProjectPageSchema,
  projectUpdateResultSchema as portableProjectUpdateResultSchema,
  type ProjectSummary as PortableProjectSummary,
} from '@canopy/protocol/portable-tasks';
import { hostIdSchema } from './index';

const projectListLimitSchema = z.number().int().min(1).max(50).default(50);

export const projectListInputSchema = z.strictObject({
  host: z.string(),
  organizationId: z.uuid().optional(),
  noCache: z.boolean().optional(),
  limit: projectListLimitSchema,
  cursor: z.uuid().optional(),
});

export const projectGetInputSchema = z.strictObject({
  host: z.string(),
  organizationId: z.uuid().optional(),
  projectId: z.uuid(),
  noCache: z.boolean().optional(),
});

export const projectCreateInputSchema = portableProjectCreateInputSchema.extend(
  { host: z.string() },
);

export const projectUpdateInputSchema = z
  .strictObject({
    host: z.string(),
    organizationId: z.uuid().optional(),
    projectId: z.uuid(),
    name: z.string().min(1).max(160).optional(),
    description: z.string().max(2000).nullable().optional(),
  })
  .refine(
    ({ name, description }) => name !== undefined || description !== undefined,
    { message: 'at least one project field must be provided' },
  );

export const hostProjectSummarySchema = z.strictObject({
  projectId: z.uuid(),
  organizationId: z.uuid().nullable(),
  host: hostIdSchema,
  name: z.string().min(1).max(160),
  status: z.enum(['active', 'archived']).nullable(),
  kind: z.enum(['repository', 'no_repository']).nullable(),
  observedAt: z.iso.datetime().nullable(),
  source: z.enum(['cached', 'live']),
});

const hostProjectReadMetadataSchema = z.strictObject({
  source: z.enum(['cached', 'live']),
  observationKind: z.enum([
    'authority',
    'server_held',
    'host_rebuilt',
    'host_rpc',
    'host_cache',
    'relay_registry',
  ]),
  observedAt: z.iso.datetime().nullable(),
  repliedAt: z.iso.datetime().nullable(),
});

export const projectListResultSchema = z.strictObject({
  host: hostIdSchema,
  items: z.array(hostProjectSummarySchema).max(50),
  nextCursor: z.uuid().nullable(),
  ...hostProjectReadMetadataSchema.shape,
});

export const projectGetResultSchema = z.strictObject({
  host: hostIdSchema,
  project: hostProjectSummarySchema,
  ...hostProjectReadMetadataSchema.shape,
});

export const projectCreateResultSchema = z.strictObject({
  host: hostIdSchema,
  project: hostProjectSummarySchema,
  receipt: portableProjectCreateResultSchema.shape.receipt,
  source: z.enum(['cached', 'live']),
  observationKind: hostProjectReadMetadataSchema.shape.observationKind,
  observedAt: z.iso.datetime().nullable(),
  repliedAt: z.iso.datetime().nullable(),
});

export const projectUpdateResultSchema = z.strictObject({
  host: hostIdSchema,
  project: hostProjectSummarySchema,
  receipt: portableProjectUpdateResultSchema.shape.receipt,
});

export type HostProjectSummary = z.infer<typeof hostProjectSummarySchema>;
export type HostProjectListResult = z.infer<typeof projectListResultSchema>;
export type HostProjectGetResult = z.infer<typeof projectGetResultSchema>;
export type HostProjectCreateResult = z.infer<typeof projectCreateResultSchema>;
export type HostProjectUpdateResult = z.infer<typeof projectUpdateResultSchema>;

type PortableProjectListResult = z.infer<typeof portableProjectPageSchema>;
type PortableProjectGetResult = z.infer<typeof portableProjectGetResultSchema>;
type PortableProjectCreateResult = z.infer<
  typeof portableProjectCreateResultSchema
>;
type PortableProjectUpdateResult = z.infer<
  typeof portableProjectUpdateResultSchema
>;

function projectSummaryForHost(
  project: PortableProjectSummary,
  host: string,
): HostProjectSummary {
  const validHost = hostIdSchema.parse(host);
  return hostProjectSummarySchema.parse({
    projectId: project.projectId,
    organizationId: project.organizationId,
    host: validHost,
    name: project.name,
    status: project.status,
    kind: project.kind,
    observedAt: project.observedAt,
    source: project.source,
  });
}

function hostObservationKind(
  observationKind: PortableProjectListResult['observationKind'],
): HostProjectListResult['observationKind'] {
  switch (observationKind) {
    case 'desktop_rebuilt':
      return 'host_rebuilt';
    case 'desktop_rpc':
      return 'host_rpc';
    case 'desktop_cache':
      return 'host_cache';
    default:
      return observationKind;
  }
}

export function projectListForHost(
  result: PortableProjectListResult,
  host: string,
): HostProjectListResult {
  const validHost = hostIdSchema.parse(host);
  return projectListResultSchema.parse({
    host: validHost,
    items: result.items.map((project) =>
      projectSummaryForHost(project, validHost),
    ),
    nextCursor: result.nextCursor,
    source: result.source,
    observationKind: hostObservationKind(result.observationKind),
    observedAt: result.observedAt,
    repliedAt: result.repliedAt,
  });
}

export function projectGetForHost(
  result: PortableProjectGetResult,
  host: string,
): HostProjectGetResult {
  const validHost = hostIdSchema.parse(host);
  return projectGetResultSchema.parse({
    host: validHost,
    project: projectSummaryForHost(result.project, validHost),
    source: result.source,
    observationKind: hostObservationKind(result.observationKind),
    observedAt: result.observedAt,
    repliedAt: result.repliedAt,
  });
}

export function projectCreateForHost(
  result: PortableProjectCreateResult,
  host: string,
): HostProjectCreateResult {
  const validHost = hostIdSchema.parse(host);
  return projectCreateResultSchema.parse({
    host: validHost,
    project: projectSummaryForHost(result.project, validHost),
    receipt: result.receipt,
    source: result.source,
    observationKind: hostObservationKind(result.observationKind),
    observedAt: result.observedAt,
    repliedAt: result.repliedAt,
  });
}

export function projectUpdateForHost(
  result: PortableProjectUpdateResult,
  host: string,
): HostProjectUpdateResult {
  const validHost = hostIdSchema.parse(host);
  return projectUpdateResultSchema.parse({
    host: validHost,
    project: projectSummaryForHost(result.project, validHost),
    receipt: result.receipt,
  });
}
