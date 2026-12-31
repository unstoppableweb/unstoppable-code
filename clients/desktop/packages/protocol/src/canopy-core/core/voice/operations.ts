import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import {
  VoiceModelInstallCancelParamsSchema,
  VoiceModelInstallParamsSchema,
  VoiceModelRemoveParamsSchema,
  VoiceModelStatusGetParamsSchema,
  VoiceModelStatusSchema,
  VoiceSpeechAvailabilitySchema,
  VoiceSpeechAvailabilityGetParamsSchema,
} from './schemas';
import {
  VoiceAgentReplyParamsSchema,
  VoiceAgentReplySchema,
  VoiceHandoffAnswerParamsSchema,
  VoiceHandoffFollowParamsSchema,
  VoiceHandoffFollowResultSchema,
  VoiceHandoffReportParamsSchema,
  VoiceHandoffReportSchema,
} from './conversation';

export const VOICE_GRANTS = {
  read: 'core.voice.read',
  write: 'core.voice.write',
} as const;

export const VOICE_ERROR_CODES = [
  'core.voice.unsupported',
  'core.voice.sourceUnavailable',
  'core.voice.chatUnavailable',
  'core.voice.agentUnavailable',
  'core.voice.handoffNotFound',
] as const;

export const VoiceErrorSchema = inherentOperationErrorSchema(VOICE_ERROR_CODES);

export const VOICE_QUERY_DEFINITIONS = defineCanopyQueryRegistry('core', {
  'core.voice.speech.availability.get': defineCanopyQuery({
    plane: 'core',
    domain: 'voice',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [VOICE_GRANTS.read],
    error: VoiceErrorSchema,
    params: VoiceSpeechAvailabilityGetParamsSchema,
    result: VoiceSpeechAvailabilitySchema,
  }),
  'core.voice.model.status.get': defineCanopyQuery({
    plane: 'core',
    domain: 'voice',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [VOICE_GRANTS.read],
    error: VoiceErrorSchema,
    params: VoiceModelStatusGetParamsSchema,
    result: VoiceModelStatusSchema,
  }),
});

export const VOICE_INSTRUCTION_DEFINITIONS = defineCanopyInstructionRegistry(
  'core',
  {
    'core.voice.model.install': defineCanopyInstruction({
      plane: 'core',
      domain: 'voice',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [VOICE_GRANTS.write],
      error: VoiceErrorSchema,
      params: VoiceModelInstallParamsSchema,
      result: VoiceModelStatusSchema,
    }),
    'core.voice.model.install.cancel': defineCanopyInstruction({
      plane: 'core',
      domain: 'voice',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [VOICE_GRANTS.write],
      error: VoiceErrorSchema,
      params: VoiceModelInstallCancelParamsSchema,
      result: VoiceModelStatusSchema,
    }),
    'core.voice.model.remove': defineCanopyInstruction({
      plane: 'core',
      domain: 'voice',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [VOICE_GRANTS.write],
      error: VoiceErrorSchema,
      params: VoiceModelRemoveParamsSchema,
      result: VoiceModelStatusSchema,
    }),
  },
);

export const VOICE_CONVERSATION_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.voice.agent.reply': defineCanopyInstruction({
      plane: 'core',
      domain: 'voice',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [VOICE_GRANTS.write],
      error: VoiceErrorSchema,
      params: VoiceAgentReplyParamsSchema,
      result: VoiceAgentReplySchema,
    }),
    'core.voice.handoff.answer': defineCanopyInstruction({
      plane: 'core',
      domain: 'voice',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [VOICE_GRANTS.write],
      error: VoiceErrorSchema,
      params: VoiceHandoffAnswerParamsSchema,
      result: VoiceAgentReplySchema,
    }),
    'core.voice.handoff.follow': defineCanopyInstruction({
      plane: 'core',
      domain: 'voice',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [VOICE_GRANTS.write],
      error: VoiceErrorSchema,
      params: VoiceHandoffFollowParamsSchema,
      result: VoiceHandoffFollowResultSchema,
    }),
    'core.voice.handoff.report': defineCanopyInstruction({
      plane: 'core',
      domain: 'voice',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [VOICE_GRANTS.write],
      error: VoiceErrorSchema,
      params: VoiceHandoffReportParamsSchema,
      result: VoiceHandoffReportSchema,
    }),
  });
