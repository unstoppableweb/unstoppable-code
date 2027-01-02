import { useEffect, type JSX } from 'react';
import { useNavigationStore } from '@/stores/navigationStore';
import { useDispatchPipelineModal } from '../activity/useDispatchPipelineModal';

export function PublicShareDispatchHost(): JSX.Element | null {
  const pending = useNavigationStore((s) => s.pendingPipelineDispatch);
  const { openDispatchPipelineModal, dispatchPipelineModal } =
    useDispatchPipelineModal();

  useEffect(() => {
    if (!pending) return;
    useNavigationStore.getState().consumePipelineDispatch();
    openDispatchPipelineModal({
      projectId: pending.projectId,
      worktreeId: pending.worktreeId,
      initialPipelineId: pending.pipelineId,
    });
  }, [pending, openDispatchPipelineModal]);

  return dispatchPipelineModal;
}
