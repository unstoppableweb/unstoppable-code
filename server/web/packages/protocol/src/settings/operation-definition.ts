import { z } from 'zod';

export type SettingsOperationKind = 'read' | 'write';

export type SettingsOperationMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE';

export type SettingsOperationTransport = 'backend' | 'auth' | 'upload';

export interface SettingsOperationRequest {
  method: SettingsOperationMethod;
  path: string;
  body?: unknown;
}

export interface SettingsUploadDefinition<TInput> {
  maxBytes: number;
  contentTypes: readonly string[];
  sign: (input: TInput) => SettingsOperationRequest;
  commit: (
    input: TInput,
    signed: SettingsSignedUpload,
  ) => SettingsOperationRequest;
}

export const settingsSignedUploadSchema = z.looseObject({
  uploadUrl: z.string().url(),
  filePath: z.string().min(1).optional(),
  objectKey: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
});

export type SettingsSignedUpload = z.infer<typeof settingsSignedUploadSchema>;

export const settingsUploadFileSchema = z.custom<Blob>(
  (value) => typeof Blob !== 'undefined' && value instanceof Blob,
);

export interface SettingsOperationDefinition<
  TKind extends SettingsOperationKind,
  TInputSchema extends z.ZodType,
  TResultSchema extends z.ZodType,
> {
  readonly kind: TKind;
  readonly transport: SettingsOperationTransport;
  readonly input: TInputSchema;
  readonly result: TResultSchema;
  readonly maxInputBytes?: number;
  readonly rejectedCredentialOn401?: true;
  readonly request: (input: z.output<TInputSchema>) => SettingsOperationRequest;
  readonly upload?: SettingsUploadDefinition<z.output<TInputSchema>>;
}

export type AnySettingsOperation = SettingsOperationDefinition<
  SettingsOperationKind,
  z.ZodType,
  z.ZodType
>;

export const DEFAULT_SETTINGS_MAX_INPUT_BYTES = 64 * 1024;

export function defineSettingsRead<
  TInputSchema extends z.ZodType,
  TResultSchema extends z.ZodType,
>(
  definition: Omit<
    SettingsOperationDefinition<'read', TInputSchema, TResultSchema>,
    'kind'
  >,
): SettingsOperationDefinition<'read', TInputSchema, TResultSchema> {
  return { kind: 'read', ...definition };
}

export function defineSettingsWrite<
  TInputSchema extends z.ZodType,
  TResultSchema extends z.ZodType,
>(
  definition: Omit<
    SettingsOperationDefinition<'write', TInputSchema, TResultSchema>,
    'kind'
  >,
): SettingsOperationDefinition<'write', TInputSchema, TResultSchema> {
  return { kind: 'write', ...definition };
}

export function settingsPathSegment(value: string | number): string {
  return encodeURIComponent(String(value));
}

export function settingsPathWithQuery(
  path: string,
  query: Readonly<Record<string, string | number | boolean | undefined | null>>,
): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query))
    if (value !== undefined && value !== null) params.set(key, String(value));
  const search = params.toString();
  return search === '' ? path : `${path}?${search}`;
}

export const settingsEmptyInputSchema = z.strictObject({});

export const settingsAcknowledgementSchema = z.union([
  z.null(),
  z.looseObject({}),
]);

export function settingsDtoSchema<T>(shape: z.ZodType): z.ZodType<T> {
  return z.custom<T>((value) => shape.safeParse(value).success);
}
