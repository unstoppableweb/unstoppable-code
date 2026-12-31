import type { ShareNotify } from './ShareDialogFrame';

export interface SharedByYouCopyLinkPort {
  readonly write: (text: string) => Promise<boolean>;
  readonly notify: ShareNotify;
}
