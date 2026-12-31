import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

import 'transcript_inset.dart';
import 'user_message_bubble.dart';

typedef VoiceTurn = ({bool agent, String text});

VoiceTurn? voiceTurnOf(ChatMessage message) {
  if (message.role != ChatRole.system) return null;
  for (final part in message.parts) {
    if (part.kind != 'voice_turn') continue;
    final speaker = part.data?['speaker'];
    final text = part.data?['text'];
    if (text is! String || text.trim().isEmpty) return null;
    if (speaker != 'user' && speaker != 'agent') return null;
    return (agent: speaker == 'agent', text: text.trim());
  }
  return null;
}

class ChatVoiceTurn extends StatelessWidget {
  const ChatVoiceTurn({super.key, required this.messageId, required this.turn});

  final String messageId;
  final VoiceTurn turn;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final words = SelectableText(
      turn.text,
      style: AppTypography.bodyLarge.copyWith(color: colors.foreground),
    );
    if (!turn.agent) {
      return UserMessageBubble(
        key: ValueKey('voice-turn-user-$messageId'),
        child: words,
      );
    }
    return Padding(
      key: ValueKey('voice-turn-agent-$messageId'),
      padding: const EdgeInsets.symmetric(horizontal: TranscriptInset.text),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        spacing: 12,
        children: [
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: Semantics(
              label: 'Voice agent',
              child: CanopyIcon(
                glyph: CanopyGlyph.voiceMode,
                size: 16,
                tint: colors.foregroundSecondary,
              ),
            ),
          ),
          Expanded(child: words),
        ],
      ),
    );
  }
}
