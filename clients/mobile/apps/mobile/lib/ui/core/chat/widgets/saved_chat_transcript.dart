import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/overlay-action/canopy_overlay_action.dart';
import 'package:mobile/ui/core/chat/view_models/transcript_projection.dart';
import 'package:mobile/ui/core/design_tokens.dart';

import 'cached_chat_transcript.dart';

class SavedChatTranscript extends StatelessWidget {
  const SavedChatTranscript({super.key, required this.rows});

  final List<TranscriptRow> rows;

  static const label = 'Showing saved messages';

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Stack(
      children: [
        Positioned.fill(
          bottom: CanopyOverlayAction.stackOffset,
          child: CachedChatTranscript(rows: rows),
        ),
        Positioned(
          left: 0,
          right: 0,
          bottom: 0,
          height: CanopyOverlayAction.stackOffset,
          child: Center(
            child: DecoratedBox(
              key: const ValueKey('saved-transcript-label'),
              decoration: BoxDecoration(
                color: colors.surfaceRaised,
                borderRadius: BorderRadius.circular(999),
                border: Border.all(color: colors.border),
              ),
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 12,
                  vertical: 4,
                ),
                child: Text(
                  label,
                  style: Theme.of(context).textTheme.labelSmall?.copyWith(
                    color: colors.foregroundSecondary,
                  ),
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }
}
