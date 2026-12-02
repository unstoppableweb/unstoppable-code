import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/app-bar/canopy_app_bar.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/ui/core/design_tokens.dart';

import 'voice_call_controller.dart';
import 'voice_call_state.dart';

/// A voice call with [computerName]. The call starts when the screen opens
/// and ends when the person leaves it.
class VoiceCallScreen extends StatefulWidget {
  const VoiceCallScreen({
    super.key,
    required this.controller,
    required this.computerName,
  });

  final VoiceCallController controller;
  final String computerName;

  @override
  State<VoiceCallScreen> createState() => _VoiceCallScreenState();
}

String voiceCallStatusLabel(VoiceCallState state) => switch (state.phase) {
  VoiceCallPhase.preparing => 'Checking your computer…',
  VoiceCallPhase.unavailable => switch (state.reason) {
    'speech_models_missing' =>
      "Your computer doesn't have its speech models set up yet.",
    'language_model_unavailable' =>
      "Your computer's model for quick tasks can't answer right now. Check Models in its settings.",
    'busy' => 'Your computer is already on a call.',
    'disabled' => 'Voice calls are off on your computer.',
    _ => "Your computer can't take voice calls. Update it and try again.",
  },
  VoiceCallPhase.connecting => 'Connecting…',
  VoiceCallPhase.listening => 'Listening',
  VoiceCallPhase.thinking => 'Thinking…',
  VoiceCallPhase.speaking => 'Speaking',
  VoiceCallPhase.muted => 'Muted',
  VoiceCallPhase.ended => switch (state.reason) {
    'connect_timeout' || 'media_failed' => "The call couldn't stay connected.",
    'session_closed' => 'The connection to your computer ended.',
    'expired' => 'The call reached its time limit.',
    'speech_failed' => "Your computer's speech engine stopped.",
    _ => 'Call ended',
  },
};

String voiceHandoffStatusLabel(String status) => switch (status) {
  'proposed' => 'Send this to the Orchestrator?',
  'confirmed' => 'Sending…',
  'sent' => 'Sent',
  'working' => 'Working',
  'waiting' => 'Needs your answer',
  'done' => 'Done',
  'failed' => "Didn't finish",
  'declined' => 'Not sent',
  _ => status,
};

class _VoiceCallScreenState extends State<VoiceCallScreen> {
  @override
  void initState() {
    super.initState();
    unawaited(widget.controller.start());
  }

  @override
  void dispose() {
    widget.controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => CanopyScaffold(
    appBar: CanopyAppBar(content: Text('Call ${widget.computerName}')),
    body: ListenableBuilder(
      listenable: widget.controller,
      builder: (context, _) => _CallBody(
        controller: widget.controller,
        computerName: widget.computerName,
      ),
    ),
  );
}

class _CallBody extends StatelessWidget {
  const _CallBody({required this.controller, required this.computerName});

  final VoiceCallController controller;
  final String computerName;

  @override
  Widget build(BuildContext context) {
    final state = controller.state;
    final colors = AppColors.of(context);
    final text = Theme.of(context).textTheme;
    final secondary = text.bodyMedium?.copyWith(
      color: colors.foregroundSecondary,
    );
    final model = controller.modelLabel;
    return SafeArea(
      child: ListView(
        padding: const EdgeInsets.fromLTRB(20, 24, 20, 24),
        children: [
          Text(
            voiceCallStatusLabel(state),
            key: const ValueKey('voice-call-status'),
            style: text.headlineSmall,
          ),
          const SizedBox(height: 8),
          Text(
            'Call audio goes straight between this phone and $computerName.',
            style: secondary,
          ),
          if (model != null) ...[
            const SizedBox(height: 4),
            Text(
              controller.modelOnComputer
                  ? 'Replies come from $model on $computerName, so nothing leaves it.'
                  : 'Replies come from $model, the cloud model your computer uses for quick tasks. Only the words of the call go to it; the audio never leaves this phone and $computerName.',
              style: secondary,
            ),
          ],
          if (state.userCaption.isNotEmpty) ...[
            const SizedBox(height: 24),
            Text('You', style: text.labelMedium),
            const SizedBox(height: 4),
            Text(state.userCaption, style: text.bodyLarge),
          ],
          if (state.assistantCaption.isNotEmpty) ...[
            const SizedBox(height: 16),
            Text(computerName, style: text.labelMedium),
            const SizedBox(height: 4),
            Text(state.assistantCaption, style: text.bodyLarge),
          ],
          for (final handoff in state.handoffs.reversed)
            _HandoffRow(
              handoff: handoff,
              live: state.live,
              onAnswer: (send) =>
                  unawaited(controller.answerHandoff(handoff.id, send: send)),
            ),
          const SizedBox(height: 32),
          if (state.live) ...[
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                CanopyButton(
                  key: const ValueKey('voice-call-mute'),
                  label: controller.muted ? 'Unmute' : 'Mute',
                  glyph: CanopyGlyph.microphone,
                  variant: CanopyButtonVariant.inline,
                  onPressed: () =>
                      unawaited(controller.setMuted(!controller.muted)),
                ),
                CanopyButton(
                  key: const ValueKey('voice-call-stop-speaking'),
                  label: 'Stop talking',
                  glyph: CanopyGlyph.stop,
                  variant: CanopyButtonVariant.inline,
                  onPressed: state.phase == VoiceCallPhase.speaking
                      ? () => unawaited(controller.stopSpeaking())
                      : null,
                ),
              ],
            ),
            const SizedBox(height: 16),
            CanopyButton(
              key: const ValueKey('voice-call-end'),
              label: 'End call',
              glyph: CanopyGlyph.phone,
              expand: true,
              onPressed: () => unawaited(controller.hangUp()),
            ),
            const SizedBox(height: 8),
            Text(
              'Ending the call or stopping a reply never stops work you sent to the Orchestrator.',
              style: text.bodySmall?.copyWith(
                color: colors.foregroundSecondary,
              ),
            ),
          ] else if (state.phase != VoiceCallPhase.preparing)
            CanopyButton(
              key: const ValueKey('voice-call-close'),
              label: 'Close',
              expand: true,
              onPressed: () => Navigator.of(context).maybePop(),
            ),
        ],
      ),
    );
  }
}

class _HandoffRow extends StatelessWidget {
  const _HandoffRow({
    required this.handoff,
    required this.live,
    required this.onAnswer,
  });

  final VoiceHandoff handoff;
  final bool live;
  final ValueChanged<bool> onAnswer;

  @override
  Widget build(BuildContext context) {
    final text = Theme.of(context).textTheme;
    final colors = AppColors.of(context);
    return Padding(
      padding: const EdgeInsets.only(top: 24),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            voiceHandoffStatusLabel(handoff.status),
            style: text.labelMedium?.copyWith(
              color: colors.foregroundSecondary,
            ),
          ),
          const SizedBox(height: 4),
          Text(handoff.request ?? handoff.title, style: text.bodyLarge),
          if (handoff.awaitingAnswer && live) ...[
            const SizedBox(height: 8),
            Wrap(
              spacing: 8,
              children: [
                CanopyButton(
                  key: ValueKey('voice-handoff-send-${handoff.id}'),
                  label: 'Send to Orchestrator',
                  onPressed: () => onAnswer(true),
                ),
                CanopyButton(
                  key: ValueKey('voice-handoff-decline-${handoff.id}'),
                  label: "Don't send",
                  variant: CanopyButtonVariant.inline,
                  onPressed: () => onAnswer(false),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }
}
