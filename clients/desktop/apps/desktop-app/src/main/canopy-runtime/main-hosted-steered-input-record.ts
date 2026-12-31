import { logMainProcessWarn } from '../lib/main-process-logging';
import type {
  RecordSteeredInput,
  SteeredInput,
} from './daemon-chat-main-hosted-inputs';

export async function recordSteeredInput(
  target: Parameters<RecordSteeredInput>[0],
  provider: Parameters<RecordSteeredInput>[1],
  { messageId, submittedText, input }: SteeredInput,
  startsTurn: boolean,
): Promise<void> {
  try {
    const { getExecutionObservabilityIngest } =
      await import('../observability/ingest');
    const { text = submittedText, ...facts } = input;
    getExecutionObservabilityIngest().observeSteeringInput({
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
      provider,
      userMessageId: messageId,
      originalUserText: text,
      submittedText,
      ...facts,
      startsTurn,
    });
  } catch (error) {
    logMainProcessWarn('Failed to record steering pickup audit', error);
  }
}
