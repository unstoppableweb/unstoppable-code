import { z } from 'zod';

export const DictationModelIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,127}$/);

export const DICTATION_MODEL_ARCHITECTURES = [
  'small-streaming',
  'medium-streaming',
] as const;
export const DictationModelArchitectureSchema = z.enum(
  DICTATION_MODEL_ARCHITECTURES,
);
export type DictationModelArchitecture = z.output<
  typeof DictationModelArchitectureSchema
>;

export const DictationModelSchema = z.strictObject({
  id: DictationModelIdSchema,
  displayName: z.string().min(1).max(128),
  architecture: DictationModelArchitectureSchema,
  language: z.string().min(2).max(35),
  sizeBytes: z.number().int().min(0),
  license: z.string().min(1).max(64),
});
export type DictationModel = z.output<typeof DictationModelSchema>;

export const DICTATION_MODEL_STATES = [
  'unsupported',
  'notInstalled',
  'downloading',
  'verifying',
  'installed',
  'failed',
] as const;
export const DictationModelStateSchema = z.enum(DICTATION_MODEL_STATES);
export type DictationModelState = z.output<typeof DictationModelStateSchema>;

export const DICTATION_MODEL_FAILURE_CODES = [
  'sourceUnavailable',
  'network',
  'checksum',
  'storage',
] as const;
export const DictationModelFailureSchema = z.strictObject({
  code: z.enum(DICTATION_MODEL_FAILURE_CODES),
  message: z.string().min(1).max(1024),
});
export type DictationModelFailure = z.output<
  typeof DictationModelFailureSchema
>;

export const DictationModelProgressSchema = z.strictObject({
  receivedBytes: z.number().int().min(0),
  totalBytes: z.number().int().min(0),
});

export const DictationModelStatusSchema = z.strictObject({
  state: DictationModelStateSchema,
  model: DictationModelSchema.nullable(),
  progress: DictationModelProgressSchema.nullable(),
  failure: DictationModelFailureSchema.nullable(),
  sourceConfigured: z.boolean(),
  extraFilesStored: z.boolean(),
  revision: z.number().int().min(0),
});
export type DictationModelStatus = z.output<typeof DictationModelStatusSchema>;

export const DictationModelStatusGetParamsSchema = z.strictObject({});

export const SpeechModelProxyHopSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('direct') }),
  z.strictObject({
    kind: z.enum(['http', 'https', 'socks4', 'socks5']),
    host: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[A-Za-z0-9._:-]+$/),
    port: z.number().int().min(1).max(65_535),
  }),
]);
export type SpeechModelProxyHop = z.output<typeof SpeechModelProxyHopSchema>;

export const SpeechModelProxySchema = z.strictObject({
  origin: z
    .string()
    .max(512)
    .regex(/^https?:\/\/[^\s/@]+$/),
  hops: z.array(SpeechModelProxyHopSchema).max(16),
});
export type SpeechModelProxy = z.output<typeof SpeechModelProxySchema>;

export const SpeechModelProxiesSchema = z.array(SpeechModelProxySchema).max(8);

export const SPEECH_MODEL_PROXY_REVISION = 2;

export const DictationModelInstallParamsSchema = z.strictObject({
  trigger: z.enum(['user', 'launch']),
  proxies: SpeechModelProxiesSchema.optional(),
});
export type DictationModelInstallParams = z.output<
  typeof DictationModelInstallParamsSchema
>;

export const DictationModelInstallCancelParamsSchema = z.strictObject({});

export const DictationModelRemoveParamsSchema = z.strictObject({});

export const DictationModelRetiredRemoveParamsSchema = z.strictObject({});
