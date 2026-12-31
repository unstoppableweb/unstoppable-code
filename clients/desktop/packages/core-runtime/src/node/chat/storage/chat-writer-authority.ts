export {
  assertChatStorageWriteAllowed,
  CHAT_STORAGE_WRITER_NAMESPACES,
  type ChatStorageWriterPrincipal,
} from '../../agent/hosting';
export {
  admitChatStorageWriter,
  type ChatStorageWriterAdmission,
} from './chat-delta-journal/writer-lock';
