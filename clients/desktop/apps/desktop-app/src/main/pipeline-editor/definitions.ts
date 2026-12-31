import { z } from 'zod/v4';
import type { PipelineEditorToolKey } from '@canopy/desktop-shared/lib/pipeline-editor-tools';
import {
  validateAutomationActionForWrite,
  validateAutomationCreateRequest,
  validateAutomationTrigger,
} from '@canopy/desktop-shared/lib/automations';
import {
  askUserQuestionJsonSchema,
  findScopedUiOnlyField,
  scopedDispatchActionSchema,
  type DispatchActionArgs,
} from '../canopy-tools/definitions';

const openLocatorSchema = z
  .object({
    pipelineId: z.string().min(1).optional(),
    cwd: z.string().min(1).optional(),
    pipelineFilePath: z.string().min(1).optional(),
    sharedRemoteId: z.string().min(1).optional(),
  })
  .refine((locator) => Boolean(locator.pipelineId ?? locator.sharedRemoteId), {
    message: 'Provide pipelineId or sharedRemoteId.',
  });

export const pipelineEditorActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('pipeline.list') }),
  z.object({ type: z.literal('pipeline.open'), locator: openLocatorSchema }),
  z.object({ type: z.literal('pipeline.create') }),
  z.object({ type: z.literal('pipeline.get_current') }),
  z.object({ type: z.literal('pipeline.set_yaml'), yaml: z.string() }),
  z.object({ type: z.literal('pipeline.save') }),
  z.object({ type: z.literal('navigation.to_list') }),
]);

export type PipelineEditorAction = z.infer<typeof pipelineEditorActionSchema>;

export const emptyArgsSchema = z.object({});
export const pipelineOpenSchema = openLocatorSchema;
export const pipelineSetYamlSchema = z.object({ yaml: z.string() });
export const pipelineGetActionDefinitionSchema = z.object({
  name: z.string().min(1),
});

export const workflowAttachmentReadSchema = z
  .object({
    blobId: z
      .string()
      .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
  })
  .strict();

export const automationListSchema = z
  .object({ includeRuns: z.boolean().optional() })
  .strict();
export const automationGetSchema = z.object({ id: z.string().min(1) }).strict();
export const automationCreateSchema = z
  .object({ input: z.record(z.string(), z.unknown()) })
  .strict();
export const automationUpdateSchema = z
  .object({
    id: z.string().min(1),
    patch: z.record(z.string(), z.unknown()),
  })
  .strict();

export type PipelineEditorAutomationAction = Extract<
  DispatchActionArgs['action'],
  {
    type:
      | 'automation.list'
      | 'automation.get'
      | 'automation.create'
      | 'automation.update'
      | 'automation.disable';
  }
>;

export type PipelineEditorAutomationToolKey = Extract<
  PipelineEditorToolKey,
  `automation_${string}`
>;

function automationRequestProblem(
  candidate: Record<string, unknown>,
): string | null {
  const uiOnlyField = findScopedUiOnlyField(candidate);
  if (uiOnlyField) return `${uiOnlyField} cannot be set by an agent.`;
  if (candidate.type === 'automation.create')
    return validateAutomationCreateRequest(candidate.input);
  const patch = candidate.patch;
  if (typeof patch !== 'object' || patch === null) return null;
  if ('schedule' in patch) {
    const scheduleError = validateAutomationTrigger(patch.schedule);
    if (scheduleError) return scheduleError;
  }
  return 'action' in patch
    ? validateAutomationActionForWrite(patch.action)
    : null;
}

export function parsePipelineEditorAutomationAction(
  key: PipelineEditorAutomationToolKey,
  rawArgs: unknown,
):
  | { ok: true; action: PipelineEditorAutomationAction }
  | { ok: false; problem?: string } {
  let candidate: Record<string, unknown>;
  switch (key) {
    case 'automation_list': {
      const parsed = automationListSchema.safeParse(rawArgs);
      if (!parsed.success) return { ok: false };
      candidate = { type: 'automation.list', ...parsed.data };
      break;
    }
    case 'automation_get': {
      const parsed = automationGetSchema.safeParse(rawArgs);
      if (!parsed.success) return { ok: false };
      candidate = { type: 'automation.get', ...parsed.data };
      break;
    }
    case 'automation_create': {
      const parsed = automationCreateSchema.safeParse(rawArgs);
      if (!parsed.success) return { ok: false };
      candidate = { type: 'automation.create', ...parsed.data };
      break;
    }
    case 'automation_update': {
      const parsed = automationUpdateSchema.safeParse(rawArgs);
      if (!parsed.success) return { ok: false };
      const { id, patch } = parsed.data;
      candidate =
        Object.keys(patch).length === 1 && patch.enabled === false
          ? { type: 'automation.disable', id }
          : { type: 'automation.update', id, patch };
      break;
    }
  }
  const parsed = scopedDispatchActionSchema.safeParse(candidate);
  if (parsed.success) {
    const action = parsed.data;
    if (
      action.type === 'automation.list' ||
      action.type === 'automation.get' ||
      action.type === 'automation.create' ||
      action.type === 'automation.update' ||
      action.type === 'automation.disable'
    )
      return { ok: true, action };
  }
  const problem = automationRequestProblem(candidate);
  return problem ? { ok: false, problem } : { ok: false };
}

export { askUserQuestionJsonSchema };
export * from '@canopy/execution-engine/lib/pipeline-editor-tool-definitions';
