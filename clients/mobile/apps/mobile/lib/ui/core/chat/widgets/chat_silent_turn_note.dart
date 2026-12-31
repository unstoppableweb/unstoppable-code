import 'package:flutter/material.dart';
import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

enum SilentTurnInput { person, background }

SilentTurnInput? silentTurnOf(ChatMessage message) {
  for (final part in message.parts) {
    if (part.kind != 'silent_turn') continue;
    return part.data?['input'] == 'person'
        ? SilentTurnInput.person
        : SilentTurnInput.background;
  }
  return null;
}

class ChatSilentTurnNote extends StatelessWidget {
  const ChatSilentTurnNote({super.key, required this.input});

  final SilentTurnInput input;

  @override
  Widget build(BuildContext context) => Text(
    switch (input) {
      SilentTurnInput.person => 'No reply',
      SilentTurnInput.background => 'Handled quietly',
    },
    style: AppTypography.bodySmall.copyWith(
      color: AppColors.of(context).foregroundMuted,
    ),
  );
}
