// The legacy Pipeline Editor chat scope, read-only from phase 01g3 of the
// workflow assistant history plan. It is one of the retired chat scopes in
// `retired-chat-scope-guard`, which every send funnel and the chat state
// service consult.
export {
  LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE,
  LegacyPipelineEditorScopeReadOnlyError,
  assertNotLegacyPipelineEditorScope,
  isLegacyPipelineEditorScope,
} from './retired-chat-scope-guard';
