import type { JSX } from 'react';
import { SubagentReferenceChip } from './SubagentReferenceChip';

export interface SubagentReferenceAttachmentProps {
  readonly title: string;
}

export function SubagentReferenceAttachment({
  title,
}: SubagentReferenceAttachmentProps): JSX.Element {
  return (
    <div className="pb-1 flex justify-end">
      <SubagentReferenceChip title={title} />
    </div>
  );
}
