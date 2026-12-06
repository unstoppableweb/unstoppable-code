import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

import 'message_bubble_surface.dart';

/// One side of a voice mode turn the computer saved in the chat, from
/// desktop voice mode or a phone's call.
typedef VoiceTurn = ({bool agent, String text});

/// The voice turn [message] holds: a system message whose `voice_turn` part
/// names its speaker and words. Null for any other message.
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

/// A saved voice turn, drawn as desktop and web draw it (`ChatVoiceTurn`):
/// the person's words in a user bubble, the voice agent's after the voice
/// mode glyph.
class ChatVoiceTurn extends StatelessWidget {
  const ChatVoiceTurn({super.key, required this.messageId, required this.turn});

  final String messageId;
  final VoiceTurn turn;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final words = SelectableText(
      turn.text,
      style: AppTypography.body.copyWith(color: colors.foreground),
    );
    if (!turn.agent) {
      return MessageBubbleSurface(
        key: ValueKey('voice-turn-user-$messageId'),
        color: colors['bg-quaternary'],
        child: words,
      );
    }
    return Padding(
      key: ValueKey('voice-turn-agent-$messageId'),
      padding: const EdgeInsets.symmetric(
        horizontal: MessageBubbleSurface.textInset,
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        spacing: 12,
        children: [
          Padding(
            padding: const EdgeInsets.only(top: 3),
            child: Semantics(
              label: 'Voice agent',
              child: CanopyIcon(
                glyph: CanopyGlyph.voiceMode,
                size: 16,
                tint: colors.foregroundMuted,
              ),
            ),
          ),
          Expanded(child: words),
        ],
      ),
    );
  }
}
