import 'package:computer_connect_core/computer_connect_core.dart'
    show
        SpeechModelsView,
        VoiceEventView,
        VoiceEventView_Caption,
        VoiceEventView_Handoff,
        VoiceEventView_State;

/// Where voice mode stands in a chat's composer.
enum VoiceModePhase {
  /// Off: the composer shows the draft.
  idle,

  /// Checking the computer, or waiting while it downloads its speech
  /// models.
  preparing,
  connecting,
  listening,
  thinking,
  speaking,
  muted,
}

/// A handoff the voice agent proposed, waiting for the person's yes or no.
/// Every other handoff step is spoken and saved in the chat.
final class VoiceHandoffProposal {
  const VoiceHandoffProposal({
    required this.id,
    required this.title,
    this.request,
  });

  final String id;
  final String title;
  final String? request;
}

/// Voice mode's view of one chat: its phase, the words being heard now,
/// the speech model download and a proposal awaiting an answer. Finished
/// turns aren't kept here: the computer saves them in the chat.
final class VoiceModeState {
  const VoiceModeState({
    this.phase = VoiceModePhase.idle,
    this.liveText = '',
    this.speechModels,
    this.proposal,
    this.issue,
  });

  final VoiceModePhase phase;

  /// What the person is saying, before it is final.
  final String liveText;

  /// The computer's speech model download while [phase] is `preparing`.
  final SpeechModelsView? speechModels;
  final VoiceHandoffProposal? proposal;

  /// Why voice mode last stopped or couldn't start, to tell the person
  /// once; null when it ended because they ended it.
  final VoiceModeIssue? issue;

  bool get active => phase != VoiceModePhase.idle;

  /// Connected to the computer, so controls apply.
  bool get live => switch (phase) {
    VoiceModePhase.idle ||
    VoiceModePhase.preparing ||
    VoiceModePhase.connecting => false,
    _ => true,
  };

  /// The speech model download, as a whole percentage, once its size is
  /// known.
  int? get downloadPercent {
    final models = speechModels;
    if (models == null || models.totalBytes <= 0) return null;
    return (models.receivedBytes * 100 ~/ models.totalBytes).clamp(0, 100);
  }

  VoiceModeState copyWith({
    VoiceModePhase? phase,
    String? liveText,
    SpeechModelsView? speechModels,
    VoiceHandoffProposal? Function()? proposal,
  }) => VoiceModeState(
    phase: phase ?? this.phase,
    liveText: liveText ?? this.liveText,
    speechModels: speechModels ?? this.speechModels,
    proposal: proposal == null ? this.proposal : proposal(),
    issue: issue,
  );
}

/// Why voice mode stopped or couldn't start: the computer's reason codes,
/// kept as they arrive and worded in the composer.
final class VoiceModeIssue {
  const VoiceModeIssue(this.code, {this.detail});

  /// An unavailable reason (`busy`, `language_model_unavailable`, ...), an
  /// end reason (`media_failed`, `expired`, ...), a refusal
  /// (`voice_call_chat_unavailable`, ...) or `microphone_denied`.
  final String code;

  /// A speech model download's failure, with `speech_models_unavailable`.
  final String? detail;
}

/// End reasons the person caused or expects, which need no explanation.
const _quietEndReasons = {'hangup', 'replaced', 'session_closed'};

VoiceModePhase? _phase(String state) => switch (state) {
  'connecting' => VoiceModePhase.connecting,
  'listening' => VoiceModePhase.listening,
  'thinking' => VoiceModePhase.thinking,
  'speaking' => VoiceModePhase.speaking,
  'muted' => VoiceModePhase.muted,
  _ => null,
};

/// What one of the computer's events for call [callId] does to voice mode.
sealed class VoiceModeStep {
  const VoiceModeStep();
}

/// The state to show next.
final class VoiceModeShow extends VoiceModeStep {
  const VoiceModeShow(this.state);
  final VoiceModeState state;
}

/// The computer ended the call, for [reason].
final class VoiceModeEnded extends VoiceModeStep {
  const VoiceModeEnded(this.reason);
  final String? reason;

  /// The issue to tell the person, or null for an end they expect.
  VoiceModeIssue? get issue =>
      reason == null || _quietEndReasons.contains(reason)
      ? null
      : VoiceModeIssue(reason!);
}

/// Nothing changes.
final class VoiceModeUnchanged extends VoiceModeStep {
  const VoiceModeUnchanged();
}

/// Applies one call event. ICE and speech model events are the
/// controller's, not the view's.
VoiceModeStep reduceVoiceEvent(
  VoiceModeState state,
  VoiceEventView event,
  String callId,
) {
  switch (event) {
    case VoiceEventView_State(callId: final id, state: 'ended', :final reason)
        when id == callId:
      return VoiceModeEnded(reason);
    case VoiceEventView_State(callId: final id, state: final next)
        when id == callId:
      final phase = _phase(next);
      if (phase == null || phase == state.phase) {
        return const VoiceModeUnchanged();
      }
      // Muting stops listening, so the words heard so far go with it.
      return VoiceModeShow(
        state.copyWith(
          phase: phase,
          liveText: phase == VoiceModePhase.muted ? '' : null,
        ),
      );
    case VoiceEventView_Caption(
          callId: final id,
          assistant: false,
          :final text,
          :final isFinal,
        )
        when id == callId:
      // A final caption becomes a saved turn in the chat.
      return VoiceModeShow(state.copyWith(liveText: isFinal ? '' : text));
    case VoiceEventView_Handoff(
          callId: final id,
          :final handoffId,
          :final status,
          :final title,
          :final request,
        )
        when id == callId:
      if (status == 'proposed') {
        return VoiceModeShow(
          state.copyWith(
            proposal: () => VoiceHandoffProposal(
              id: handoffId,
              title: title,
              request: request,
            ),
          ),
        );
      }
      // Answered, by voice or a tap: the voice agent says what happened.
      if (state.proposal?.id != handoffId) return const VoiceModeUnchanged();
      return VoiceModeShow(state.copyWith(proposal: () => null));
    default:
      return const VoiceModeUnchanged();
  }
}
