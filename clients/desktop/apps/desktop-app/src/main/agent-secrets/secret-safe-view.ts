import type {
  ActivityFileDiffResponse,
  FileContentResponse,
  FileDocumentBytesResponse,
  FilePreviewResponse,
  TurnFileDiffResponse,
} from '@canopy/desktop-shared/types';
import type { RemoteControlFileReadRangeReply } from '@canopy/protocol/remote-control/file-read-range';
import type {
  RemoteControlDiffPayload,
  RemoteControlFilePreview,
} from '@canopy/protocol/remote-control/shell';

declare const SECRET_SAFE: unique symbol;

export type SecretSafe<Value> = Value & { readonly [SECRET_SAFE]: true };

export type Screened<Value> = Value extends ''
  ? Value
  : Value extends string
    ? SecretSafe<Value> | ''
    : Value extends Uint8Array
      ? SecretSafe<Value>
      : Value extends object
        ? { readonly [Key in keyof Value]: Screened<Value[Key]> }
        : Value;

type ScreenedField =
  | 'bytes'
  | 'content'
  | 'imagePreview'
  | 'newValue'
  | 'oldValue'
  | 'patch';

export type SecretSafeReply<Reply> = Reply extends object
  ? {
      [Key in keyof Reply]: Key extends ScreenedField
        ? Screened<Reply[Key]>
        : Reply[Key];
    }
  : Reply;

type ViewShape =
  | Pick<FilePreviewResponse, 'content' | 'filename' | 'sizeBytes'>
  | Pick<FileContentResponse, 'content' | 'filename' | 'sizeBytes'>
  | Pick<
      Extract<FileDocumentBytesResponse, { status: 'ready' }>,
      'bytes' | 'filename' | 'sizeBytes'
    >
  | Pick<
      Extract<RemoteControlFileReadRangeReply, { kind: 'bytes' }>,
      'content' | 'returnedBytes'
    >
  | Pick<ActivityFileDiffResponse, 'newValue' | 'oldValue'>
  | Pick<TurnFileDiffResponse, 'newValue' | 'oldValue'>
  | Pick<RemoteControlFilePreview, 'content' | 'path' | 'size' | 'version'>
  | Pick<Required<RemoteControlDiffPayload>, 'files' | 'patch'>;

export type SecretSafeView<View> = {
  readonly [Key in keyof View]: Key extends 'cut' | 'kind' | 'paths'
    ? View[Key]
    : Screened<View[Key]>;
};

type RawView<Value> = Value extends object
  ? Required<Value> extends ViewShape
    ? Value extends SecretSafeReply<Value>
      ? never
      : Value
    : never
  : never;

type Items<Value> = Value extends readonly (infer Item)[] ? Item : Value;

type Within<Value> = Value extends readonly (infer Item)[]
  ? Item
  : Value extends object
    ? Items<Value[keyof Value]>
    : never;

export type SecretCheckedChannel<Reply> = [
  RawView<Awaited<Reply>> | RawView<Within<Awaited<Reply>>>,
] extends [never]
  ? string
  : 'This reply holds a file or diff view that skipped secretSafeView.';
