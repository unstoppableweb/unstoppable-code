import 'package:computer_connect_core/computer_connect_core.dart'
    show BotIdentityView;
import 'package:mobile/ui/core/orchestrator_name.dart';

import 'voice_mode_state.dart';

const voiceOrchestratorProjectId = 'app-advisor';

enum VoiceModeTalker { agent, person, none }

VoiceModeTalker voiceModeTalker(VoiceModeState state) => switch (state.phase) {
  VoiceModePhase.speaking => VoiceModeTalker.agent,
  VoiceModePhase.listening => VoiceModeTalker.person,
  _ => VoiceModeTalker.none,
};

String voiceAgentName(
  BotIdentityView? bot,
  String? projectId, {
  required String? orchestratorName,
}) {
  final name = bot?.name.trim() ?? '';
  if (name.isNotEmpty) return name;
  if (projectId == voiceOrchestratorProjectId) {
    return orchestratorDisplayName(orchestratorName);
  }
  return 'Voice agent';
}

typedef VoiceModeCaptions = ({
  String? previous,
  String? live,
  bool liveIsAgent,
});

VoiceModeCaptions voiceModeCaptions(VoiceModeState state) {
  final heard = state.liveText.trim();
  final said = state.agentText.trim();
  String? orNull(String text) => text.isEmpty ? null : text;
  if (heard.isNotEmpty && state.phase != VoiceModePhase.speaking) {
    return (previous: orNull(said), live: heard, liveIsAgent: false);
  }
  if (said.isNotEmpty) {
    return (previous: orNull(heard), live: said, liveIsAgent: true);
  }
  return (previous: null, live: orNull(heard), liveIsAgent: false);
}
