import type { BaseEditor, BaseRange, Descendant } from 'slate';
import type { HistoryEditor } from 'slate-history';
import type { ReactEditor } from 'slate-react';

export type ParagraphElement = {
  type: 'paragraph';
  children: (CustomText | FileReferenceElement)[];
};

export type FileReferenceElement = {
  type: 'file-reference';
  displayPath: string;
  absolutePath: string;
  repoName?: string;
  kind?: string;
  children: [{ text: '' }];
};

export type CustomElement = ParagraphElement | FileReferenceElement;

export type CustomText = {
  text: string;
  pendingInsertion?: string;
};

export type CustomRange = BaseRange & { pendingInsertion?: string };

export type ChatEditor = BaseEditor & ReactEditor & HistoryEditor;

export interface SerializedFileReference {
  displayPath: string;
  absolutePath: string;
  repoName?: string;
  kind?: string;
  textStart?: number;
}

export interface SerializedEditorValue {
  text: string;
  fileReferences: SerializedFileReference[];
}

export type SlashCommandTriggerCharacter = '/' | '$';

export interface SlashCommandOption {
  name: string;
  description?: string;
  displayName?: string;
  insertText?: string;
  category?: string;
  namespace?: string;
  memberName?: string;
  browseNamespace?: string;
  menuGroup?: string;
  section?: 'discovered' | 'available';
  data?: unknown;
  disabledReason?: string;
  requiresResolution?: boolean;
}

export type SlashCommandPreparation = boolean | { insertText: string };

export interface FileMentionOption {
  repoId: string;
  repoName: string;
  relativePath: string;
  filename: string;
  absolutePath: string;
  matchedIndices?: number[];
  isAttachment?: boolean;
  kind?: string;
}

declare module 'slate' {
  interface CustomTypes {
    Editor: ChatEditor;
    Element: CustomElement;
    Text: CustomText;
    Range: CustomRange;
  }
}

const INITIAL_VALUE: Descendant[] = [
  {
    type: 'paragraph',
    children: [{ text: '' }],
  },
];
Object.freeze(INITIAL_VALUE);

export function createEmptyValue(): Descendant[] {
  return structuredClone(INITIAL_VALUE);
}
