import { useRef, useState } from 'react';

const EDIT_CHAT_PERCENT = 40;

export interface WorkflowEditViewState {
  readonly open: boolean;
  readonly openRef: { readonly current: boolean };
  readonly chatPercent: number;
  readonly setChatPercent: (percent: number) => void;
}

export function useWorkflowEditView(
  pipelineEditorOpen: boolean,
): WorkflowEditViewState {
  const [chatPercent, setChatPercent] = useState(EDIT_CHAT_PERCENT);
  const openRef = useRef(pipelineEditorOpen);
  openRef.current = pipelineEditorOpen;
  return {
    open: pipelineEditorOpen,
    openRef,
    chatPercent,
    setChatPercent,
  };
}
