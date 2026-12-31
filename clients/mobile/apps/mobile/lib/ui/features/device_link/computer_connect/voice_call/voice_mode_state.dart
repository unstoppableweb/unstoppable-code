import 'package:computer_connect_core/computer_connect_core.dart'
    show
        SpeechModelsView,
        VoiceEventView,
        VoiceEventView_Caption,
        VoiceEventView_Handoff,
        VoiceEventView_State;

enum VoiceModePhase {
  idle,

  preparing,

  calling,

  connecting,
  listening,
  thinking,
  speaking,
  muted,
}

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

  final String liveText;

  final String agentText;

  final int? startedAt;

  final SpeechModelsView? speechModels;
  final VoiceHandoffProposal? proposal;

  final Set<String> workingHandoffs;

  final VoiceModeIssue? issue;

  bool get active => phase != VoiceModePhase.idle;

  bool get handoffWorking => workingHandoffs.isNotEmpty;

  bool get live => switch (phase) {
    VoiceModePhase.idle ||
    VoiceModePhase.preparing ||
    VoiceModePhase.calling ||
    VoiceModePhase.connecting => false,
    _ => true,
  };

  bool get outgoing =>
      phase == VoiceModePhase.preparing || phase == VoiceModePhase.calling;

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

final class VoiceModeIssue {
  const VoiceModeIssue(this.code, {this.detail});

  final String code;

  final String? detail;
}

const _quietEndReasons = {'hangup', 'replaced', 'session_closed'};

VoiceModePhase? _phase(String state) => switch (state) {
  'connecting' => VoiceModePhase.connecting,
  'listening' => VoiceModePhase.listening,
  'thinking' => VoiceModePhase.thinking,
  'speaking' => VoiceModePhase.speaking,
  'muted' => VoiceModePhase.muted,
  _ => null,
};

sealed class VoiceModeStep {
  const VoiceModeStep();
}

final class VoiceModeShow extends VoiceModeStep {
  const VoiceModeShow(this.state);
  final VoiceModeState state;
}

final class VoiceModeEnded extends VoiceModeStep {
  const VoiceModeEnded(this.reason);
  final String? reason;

  VoiceModeIssue? get issue =>
      reason == null || _quietEndReasons.contains(reason)
      ? null
      : VoiceModeIssue(reason!);
}

final class VoiceModeUnchanged extends VoiceModeStep {
  const VoiceModeUnchanged();
}

const _workingStatuses = {'sent', 'working'};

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
      if (phase == null ||
          phase == state.phase ||
          (state.outgoing && phase == VoiceModePhase.connecting)) {
        return const VoiceModeUnchanged();
      }
      final shown = state.copyWith(
        phase: phase,
        liveText: phase == VoiceModePhase.muted ? '' : null,
      );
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
