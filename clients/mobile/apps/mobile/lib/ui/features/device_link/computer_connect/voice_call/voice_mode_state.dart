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
  /// models. The call screen already shows, without ringing.
  preparing,

  /// The computer took the call and it rings: media connects and the
  /// computer makes the greeting's audio. Nothing the person says leaves
  /// the phone until the computer can speak and the call is answered.
  calling,

  /// The call reconnects after it was answered.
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

/// Voice mode's view of one chat: its phase, the words being heard and
/// spoken now, the speech model download, a proposal awaiting an answer and
/// the handed-off work still running. Finished turns aren't kept here: the
/// computer saves them in the chat.
final class VoiceModeState {
  const VoiceModeState({
    this.phase = VoiceModePhase.idle,
    this.liveText = '',
    this.agentText = '',
    this.startedAt,
    this.speechModels,
    this.proposal,
    this.workingHandoffs = const {},
    this.issue,
  });

  final VoiceModePhase phase;

  /// What the person is saying, before it is final.
  final String liveText;

  /// What the voice agent is saying, or last said. The person talking again
  /// clears it; their final words don't bring it back.
  final String agentText;

  /// When the call was answered, in epoch milliseconds. A reconnect keeps
  /// it; null until then.
  final int? startedAt;

  /// The computer's speech model download while [phase] is `preparing`.
  final SpeechModelsView? speechModels;
  final VoiceHandoffProposal? proposal;

  /// Handoffs the voice agent sent that the chat's agent hasn't finished.
  final Set<String> workingHandoffs;

  /// Why voice mode last stopped or couldn't start, until the next start or
  /// a dismiss; null when it ended because the person ended it.
  final VoiceModeIssue? issue;

  bool get active => phase != VoiceModePhase.idle;

  /// Work the voice agent handed off is running.
  bool get handoffWorking => workingHandoffs.isNotEmpty;

  /// Connected to the computer, so controls apply.
  bool get live => switch (phase) {
    VoiceModePhase.idle ||
    VoiceModePhase.preparing ||
    VoiceModePhase.calling ||
    VoiceModePhase.connecting => false,
    _ => true,
  };

  /// Preparing or ringing: the call isn't answered yet.
  bool get outgoing =>
      phase == VoiceModePhase.preparing || phase == VoiceModePhase.calling;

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
    String? agentText,
    int? startedAt,
    SpeechModelsView? speechModels,
    VoiceHandoffProposal? Function()? proposal,
    Set<String>? workingHandoffs,
    VoiceModeIssue? Function()? issue,
  }) => VoiceModeState(
    phase: phase ?? this.phase,
    liveText: liveText ?? this.liveText,
    agentText: agentText ?? this.agentText,
    startedAt: startedAt ?? this.startedAt,
    speechModels: speechModels ?? this.speechModels,
    proposal: proposal == null ? this.proposal : proposal(),
    workingHandoffs: workingHandoffs ?? this.workingHandoffs,
    issue: issue == null ? this.issue : issue(),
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

/// Handoff statuses while the chat's agent works on what it was sent.
const _workingStatuses = {'sent', 'working'};

/// Applies one call event at [nowMs] (epoch milliseconds). ICE and speech
/// model events are the controller's, not the view's. Events for another
/// call change nothing.
VoiceModeStep reduceVoiceEvent(
  VoiceModeState state,
  VoiceEventView event,
  String callId, {
  required int nowMs,
}) {
  switch (event) {
    case VoiceEventView_State(callId: final id, state: 'ended', :final reason)
        when id == callId:
      return VoiceModeEnded(reason);
    case VoiceEventView_State(callId: final id, state: final next)
        when id == callId:
      final phase = _phase(next);
      // Ringing isn't connecting: the call isn't up yet to reconnect.
      if (phase == null ||
          phase == state.phase ||
          (state.outgoing && phase == VoiceModePhase.connecting)) {
        return const VoiceModeUnchanged();
      }
      final shown = state.copyWith(
        phase: phase,
        // Muting stops listening, so the words heard so far go with it.
        liveText: phase == VoiceModePhase.muted ? '' : null,
      );
      // The timer starts when the call is answered; a reconnect keeps it.
      return VoiceModeShow(
        shown.live && state.startedAt == null
            ? shown.copyWith(startedAt: nowMs)
            : shown,
      );
    case VoiceEventView_Caption(callId: final id, assistant: true, :final text)
        when id == callId:
      if (text == state.agentText) return const VoiceModeUnchanged();
      return VoiceModeShow(state.copyWith(agentText: text));
    case VoiceEventView_Caption(callId: final id, :final text, :final isFinal)
        when id == callId:
      // A final caption becomes a saved turn in the chat. The person talking
      // clears what the agent said, and a final caption doesn't restore it.
      return VoiceModeShow(
        isFinal
            ? state.copyWith(liveText: '')
            : state.copyWith(liveText: text, agentText: ''),
      );
    case VoiceEventView_Handoff(
          callId: final id,
          :final handoffId,
          :final status,
          :final title,
          :final request,
        )
        when id == callId:
      final working = _workingStatuses.contains(status);
      final workingHandoffs =
          working == state.workingHandoffs.contains(handoffId)
          ? null
          : Set<String>.unmodifiable(
              working
                  ? {...state.workingHandoffs, handoffId}
                  : state.workingHandoffs.difference({handoffId}),
            );
      if (status == 'proposed') {
        // A newer proposal replaces the one on screen.
        return VoiceModeShow(
          state.copyWith(
            proposal: () => VoiceHandoffProposal(
              id: handoffId,
              title: title,
              request: request,
            ),
            workingHandoffs: workingHandoffs,
          ),
        );
      }
      // Answered, by voice or a tap: the voice agent says what happened. A
      // status for an older proposal leaves the current one.
      final clears = state.proposal?.id == handoffId;
      if (!clears && workingHandoffs == null) {
        return const VoiceModeUnchanged();
      }
      return VoiceModeShow(
        state.copyWith(
          proposal: clears ? () => null : null,
          workingHandoffs: workingHandoffs,
        ),
      );
    default:
      return const VoiceModeUnchanged();
  }
}
