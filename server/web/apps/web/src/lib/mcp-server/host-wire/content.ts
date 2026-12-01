import { z } from 'zod';
import {
  fileSummarySchema as portableFileSummarySchema,
  planSummarySchema as portablePlanSummarySchema,
  planDetailSchema as portablePlanDetailSchema,
  pipelineSummarySchema as portablePipelineSummarySchema,
  pipelineRunSchema as portablePipelineRunSchema,
  pullRequestSummarySchema,
  readMetadataShape,
} from '@canopy/protocol/portable-tasks';
import { hostIdSchema } from './index';

const uuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
const contentReadMetadataShape = {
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
};
const hostShape = { host: hostIdSchema };
export const fileSummarySchema = portableFileSummarySchema.extend(hostShape);
export const filePageSchema = z.strictObject({
  ...hostShape,
  items: z.array(fileSummarySchema).max(100),
  nextCursor: uuidSchema.nullable(),
  ...contentReadMetadataShape,
});
export const fileReadResultSchema = z.strictObject({
  ...hostShape,
  fileId: uuidSchema,
  content: z
    .string()
    .refine(
      (value): boolean => new TextEncoder().encode(value).length <= 49152,
    ),
  truncated: z.boolean(),
  ...contentReadMetadataShape,
});
export const planSummarySchema = portablePlanSummarySchema.extend(hostShape);
export const planDetailSchema = portablePlanDetailSchema.extend(hostShape);
export const planPageSchema = z.strictObject({
  ...hostShape,
  items: z.array(planSummarySchema).max(100),
  nextCursor: uuidSchema.nullable(),
  ...contentReadMetadataShape,
});
export const planGetResultSchema = z.strictObject({
  ...hostShape,
  plan: planDetailSchema,
  ...contentReadMetadataShape,
});
// A cloud pipeline (CAN-6340) is named by its definition ID, such as
// `shared:canopy-cloud:<id>` or `curated:<key>`, and its runs belong to no
// project or task yet, so the managed host widens the portable IDs.
const pipelineIdSchema = z.string().min(1).max(512);
const cloudPipelineShape = {
  pipelineId: pipelineIdSchema,
  projectId: uuidSchema.nullable(),
  worktreeId: uuidSchema.nullable(),
};
export const pipelineSummarySchema = portablePipelineSummarySchema.extend({
  ...hostShape,
  ...cloudPipelineShape,
  latestRun: portablePipelineSummarySchema.shape.latestRun
    .unwrap()
    .extend(hostShape)
    .nullable(),
});
export const pipelinePageSchema = z.strictObject({
  ...hostShape,
  items: z.array(pipelineSummarySchema).max(100),
  nextCursor: uuidSchema.nullable(),
  ...contentReadMetadataShape,
});
export const pipelineRunSchema = portablePipelineRunSchema.extend({
  ...hostShape,
  ...cloudPipelineShape,
});
export const pipelineRunGetResultSchema = z.strictObject({
  ...hostShape,
  run: pipelineRunSchema,
  ...contentReadMetadataShape,
});
export const pullRequestResultSchema = z.strictObject({
  ...hostShape,
  projectId: uuidSchema,
  worktreeId: uuidSchema,
  pullRequest: pullRequestSummarySchema.extend(hostShape).nullable(),
  ...contentReadMetadataShape,
});
export const deliverableSummarySchema = z.strictObject({
  ...hostShape,
  deliverableId: uuidSchema,
  filename: z.string().min(1).max(255),
  mediaType: z.string().min(1).max(255),
  sizeBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  contentSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  createdAt: z.iso.datetime(),
});
export const deliverablePageSchema = z.strictObject({
  ...hostShape,
  items: z.array(deliverableSummarySchema).max(100),
  nextCursor: uuidSchema.nullable(),
  ...contentReadMetadataShape,
});
export const deliverableGetResultSchema = z.strictObject({
  ...hostShape,
  deliverable: z.strictObject({
    ...hostShape,
    deliverableId: uuidSchema,
    filename: z.string().min(1).max(255).nullable(),
    mediaType: z.string().min(1).max(255).nullable(),
    sizeBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  }),
  content: z.string().max(49152).nullable(),
  binary: z.boolean(),
  truncated: z.boolean(),
  ...contentReadMetadataShape,
});

export type HostFilePage = z.infer<typeof filePageSchema>;
export type HostFileReadResult = z.infer<typeof fileReadResultSchema>;
export type HostPlanPage = z.infer<typeof planPageSchema>;
export type HostPlanGetResult = z.infer<typeof planGetResultSchema>;
export type HostPipelinePage = z.infer<typeof pipelinePageSchema>;
export type HostPipelineRunGetResult = z.infer<
  typeof pipelineRunGetResultSchema
>;
export type HostPullRequestResult = z.infer<typeof pullRequestResultSchema>;
export type HostDeliverablePage = z.infer<typeof deliverablePageSchema>;
export type HostDeliverableGetResult = z.infer<
  typeof deliverableGetResultSchema
>;

type ReadMetadata = z.infer<z.ZodObject<typeof readMetadataShape>>;
type ContentReadMetadata = z.infer<
  z.ZodObject<typeof contentReadMetadataShape>
>;
/** Projects read provenance without exposing transport-specific vocabulary. */
export function projectContentMetadata(
  metadata: ReadMetadata,
): ContentReadMetadata {
  let observationKind: ContentReadMetadata['observationKind'];
  switch (metadata.observationKind) {
    case 'desktop_rebuilt':
      observationKind = 'host_rebuilt';
      break;
    case 'desktop_rpc':
      observationKind = 'host_rpc';
      break;
    case 'desktop_cache':
      observationKind = 'host_cache';
      break;
    default:
      observationKind = metadata.observationKind;
  }
  return {
    source: metadata.source,
    observationKind,
    observedAt: metadata.observedAt,
    repliedAt: metadata.repliedAt,
  };
}
