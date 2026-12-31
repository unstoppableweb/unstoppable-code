/**
 * Which process may open a chat storage writer (CAN-6995, chat host design
 * §2.2 item 2): the row gate (`node/agent/hosting.ts`) and the admission
 * every scope write starts with (`chat-delta-journal/writer-lock.ts`), in
 * one import for callers outside the writer.
 */
export {
  assertChatStorageWriteAllowed,
  CHAT_STORAGE_WRITER_NAMESPACES,
  type ChatStorageWriterPrincipal,
} from '../../agent/hosting';
export {
  admitChatStorageWriter,
  type ChatStorageWriterAdmission,
} from './chat-delta-journal/writer-lock';
