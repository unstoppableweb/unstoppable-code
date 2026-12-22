import { z } from 'zod';
import { INTERFACE_TOOL_NAMES } from '@canopy/protocol/canopy-core';
import {
  isChatTabPluginSelections,
  normalizePluginSelections,
} from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { isTurnLaunchProvider, type TurnLaunchHostMember } from './turn-launch';

/**
 * JSON-like data: no function, class instance, symbol or undefined member,
 * so the record crosses to a serving host by value.
 */
type PlainData =
  | null
  | boolean
  | number
  | string
  | readonly PlainData[]
  | { readonly [key: string]: PlainData };

/** Chat plugin selections, checked strictly and then normalized. */
const PluginSelectionsSchema = z
  .unknown()
  .refine(isChatTabPluginSelections)
  .transform(normalizePluginSelections);

const PlainDataSchema: z.ZodType<PlainData> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number(),
    z.string(),
    z.array(PlainDataSchema),
    z.record(z.string(), PlainDataSchema),
  ]),
);

/**
 * What the serving host builds a Pipeline Editor turn's tool runtime from
 * (`createPipelineEditorToolRuntime`). Its running turn is read through the
 * serving host's own editor turn registry, never carried.
 */
const PipelineEditorRuntimeDescriptorSchema = z.strictObject({
  projectId: z.string().min(1),
  worktreeId: z.string().min(1),
  chatId: z.string().min(1),
  providerType: z.string().refine(isTurnLaunchProvider),
  model: z.string().min(1).nullable(),
  pluginSelections: PluginSelectionsSchema.nullable(),
  deferredToolsAllowed: z.boolean(),
});

/**
 * One schema per host-class session member. App Advisor's runtime
 * descriptor joins with its surface (2c-2b); until then an App Advisor turn
 * is never served.
 */
const TURN_HOST_MEMBER_SCHEMAS = {
  nativeHistory: z.strictObject({
    persist: z.literal(false),
    /** The turn a deferred-tools continuation replays through, if any. */
    continuedUserMessageId: z.string().min(1).nullable(),
  }),
  pluginSelections: PluginSelectionsSchema,
  packageOverlay: PlainDataSchema,
  inheritedCapabilityOverlay: PlainDataSchema,
  accountResolution: z.literal('unattended'),
  sharedConnectionWrites: z.record(z.string(), z.array(z.string())),
  artifactRepublishAutomationId: z.string().min(1),
  assistantMode: z.enum(['default', 'app-advisor', 'pipeline-editor']),
  toolProfileHash: z.string(),
  interfaceTools: z.array(
    z
      .string()
      .refine((name) =>
        INTERFACE_TOOL_NAMES.some((known): boolean => known === name),
      ),
  ),
  appAdvisorMemoryTools: z.boolean(),
  appAdvisorDecisionTool: z.boolean(),
  appAdvisorWorkTools: z.boolean(),
  pipelineEditorRuntime: PipelineEditorRuntimeDescriptorSchema,
} satisfies Record<
  Exclude<TurnLaunchHostMember, 'appAdvisorRuntime'>,
  z.ZodTypeAny
>;

/**
 * Host-class session members of one turn as data (CAN-6995 S1b-2c): the
 * descriptors and ids the serving host composes its runtimes and ports
 * from, never the runtimes, closures, handles or secrets themselves.
 */
export const TurnHostMembersSchema = z
  .strictObject(TURN_HOST_MEMBER_SCHEMAS)
  .partial();

export type TurnHostMembers = z.infer<typeof TurnHostMembersSchema>;

export type PipelineEditorRuntimeDescriptor = z.infer<
  typeof PipelineEditorRuntimeDescriptorSchema
>;

function isPlainValue(value: unknown): boolean {
  if (value === null) return true;
  switch (typeof value) {
    case 'boolean':
    case 'number':
    case 'string':
      return true;
    case 'object': {
      const prototype: unknown = Object.getPrototypeOf(value);
      if (Array.isArray(value)) return value.every(isPlainValue);
      if (prototype !== Object.prototype && prototype !== null) return false;
      return Object.values(value).every(
        (member) => member === undefined || isPlainValue(member),
      );
    }
    default:
      return false;
  }
}

export type TurnHostMembersParse =
  | { ok: true; members: TurnHostMembers }
  | { ok: false; reason: string };

/**
 * The record as a serving host receives it: plain data, structurally cloned
 * and parsed. A function, class instance or unknown member anywhere fails it.
 */
export function receiveTurnHostMembers(value: unknown): TurnHostMembersParse {
  if (!isPlainValue(value))
    return { ok: false, reason: 'the record holds more than plain data' };
  const parsed = TurnHostMembersSchema.safeParse(structuredClone(value));
  return parsed.success
    ? { ok: true, members: parsed.data }
    : {
        ok: false,
        reason: `the record is outside its schema at ${parsed.error.issues[0]?.path.join('.') || 'its root'}`,
      };
}
