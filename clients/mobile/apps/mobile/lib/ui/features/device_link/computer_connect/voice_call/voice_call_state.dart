import 'package:computer_connect_core/computer_connect_core.dart'
    show
        VoiceEventView,
        VoiceEventView_Caption,
        VoiceEventView_Handoff,
        VoiceEventView_State;

/// Where a call stands, as the screen shows it.
enum VoiceCallPhase {
  preparing,
  unavailable,
  connecting,
  listening,
  thinking,
  speaking,
  muted,
  ended,
}

/// A task the call proposed or sent to the Orchestrator.
final class VoiceHandoff {
  const VoiceHandoff({
    required this.id,
    required this.title,
    required this.status,
    this.request,
  });

  final String id;
  final String title;

  /// `proposed`, `confirmed`, `sent`, `working`, `waiting`, `done`,
  /// `failed` or `declined`.
  final String status;
  final String? request;

  bool get awaitingAnswer => status == 'proposed';
}

/// The call's view: its phase, the latest captions and its handoffs. It
/// keeps no transcript: each caption replaces the one before it.
final class VoiceCallState {
  const VoiceCallState({
    this.phase = VoiceCallPhase.preparing,
    this.reason,
    this.userCaption = '',
    this.assistantCaption = '',
    this.handoffs = const [],
  });

  final VoiceCallPhase phase;

  /// Why the call is unavailable or ended, as the computer said it.
  final String? reason;
  final String userCaption;
  final String assistantCaption;
  final List<VoiceHandoff> handoffs;

  bool get live =>
      phase != VoiceCallPhase.preparing &&
      phase != VoiceCallPhase.unavailable &&
      phase != VoiceCallPhase.ended;

  VoiceCallState copyWith({
    VoiceCallPhase? phase,
    String? reason,
    String? userCaption,
    String? assistantCaption,
    List<VoiceHandoff>? handoffs,
  }) => VoiceCallState(
    phase: phase ?? this.phase,
    reason: reason ?? this.reason,
    userCaption: userCaption ?? this.userCaption,
    assistantCaption: assistantCaption ?? this.assistantCaption,
    handoffs: handoffs ?? this.handoffs,
  );
}

/// The most handoffs the call screen keeps.
const maxVoiceHandoffs = 5;

VoiceCallPhase? _phase(String state) => switch (state) {
  'connecting' => VoiceCallPhase.connecting,
  'listening' => VoiceCallPhase.listening,
  'thinking' => VoiceCallPhase.thinking,
  'speaking' => VoiceCallPhase.speaking,
  'muted' => VoiceCallPhase.muted,
  'ended' => VoiceCallPhase.ended,
  _ => null,
};

/// Applies one of the computer's events for call [callId]. ICE events are
/// the transport's, not the view's, and leave the state as it is.
VoiceCallState reduceVoiceEvent(
  VoiceCallState state,
  VoiceEventView event,
  String callId,
) {
  if (state.phase == VoiceCallPhase.ended) return state;
  switch (event) {
    case VoiceEventView_State(
          callId: final id,
          state: final next,
          :final reason,
        )
        when id == callId:
      final phase = _phase(next);
      return phase == null
          ? state
          : state.copyWith(phase: phase, reason: reason);
    case VoiceEventView_Caption(callId: final id, :final assistant, :final text)
        when id == callId:
      return assistant
          ? state.copyWith(assistantCaption: text)
          : state.copyWith(userCaption: text);
    case VoiceEventView_Handoff(
          callId: final id,
          :final handoffId,
          :final status,
          :final title,
          :final request,
        )
        when id == callId:
      final handoffs = [
        for (final handoff in state.handoffs)
          if (handoff.id != handoffId) handoff,
        VoiceHandoff(
          id: handoffId,
          title: title,
          status: status,
          request:
              request ??
              state.handoffs
                  .where((handoff) => handoff.id == handoffId)
                  .firstOrNull
                  ?.request,
        ),
      ];
      return state.copyWith(
        handoffs: handoffs.length > maxVoiceHandoffs
            ? handoffs.sublist(handoffs.length - maxVoiceHandoffs)
            : handoffs,
      );
    default:
      return state;
  }
}
