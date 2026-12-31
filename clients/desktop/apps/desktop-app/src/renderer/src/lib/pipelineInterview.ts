import { raiseActionFailure } from '@/stores/actionFailureStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';

export const PIPELINE_INTERVIEW_PROMPT =
  'Interview me to help me build a workflow, then save it with the pipeline tools.';

export async function startPipelineInterviewChat(): Promise<boolean> {
  try {
    await useStandaloneChatStore.getState().createStandaloneChatWithMessage({
      message: PIPELINE_INTERVIEW_PROMPT,
    });
  } catch (error) {
    raiseActionFailure('page:workflows', {
      source: 'workflow-interview-start',
      message: "Couldn't start the chat.",
      caught: error,
      retry: startPipelineInterviewChat,
    });
    return false;
  }
  useNavigationStore.getState().navigate('chat');
  return true;
}
