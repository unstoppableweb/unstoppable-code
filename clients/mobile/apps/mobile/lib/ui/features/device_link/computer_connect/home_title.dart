import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

/// Home's large title, with what waits on the person beneath it: how many
/// recent chats need them and how many are unread, each only when nonzero.
class HomeTitle extends StatelessWidget {
  const HomeTitle({
    super.key,
    required this.needsYouCount,
    required this.unreadCount,
  });

  final int needsYouCount;
  final int unreadCount;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Column(
      key: const ValueKey('home-title'),
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Semantics(
          header: true,
          child: Text(
            'Home',
            style: AppTypography.largeTitle.copyWith(color: colors.foreground),
          ),
        ),
        if (needsYouCount > 0 || unreadCount > 0)
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                if (needsYouCount > 0)
                  _CountPill(
                    key: const ValueKey('home-needs-you-count'),
                    label: '$needsYouCount needs you',
                    fill: colors['bg-attention-muted'],
                    ink: colors['fg-attention'],
                  ),
                if (unreadCount > 0)
                  _CountPill(
                    key: const ValueKey('home-unread-count'),
                    label: '$unreadCount unread',
                    fill: colors['bg-accent-muted'],
                    ink: colors['fg-accent'],
                  ),
              ],
            ),
          ),
      ],
    );
  }
}

class _CountPill extends StatelessWidget {
  const _CountPill({
    super.key,
    required this.label,
    required this.fill,
    required this.ink,
  });

  final String label;
  final Color fill, ink;

  @override
  Widget build(BuildContext context) => DecoratedBox(
    decoration: ShapeDecoration(color: fill, shape: const StadiumBorder()),
    child: Padding(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
      child: Text(
        label,
        style: AppTypography.strong.copyWith(
          fontSize: 13,
          height: 18 / 13,
          color: ink,
          fontFeatures: [
            ...AppTypography.features,
            const FontFeature.tabularFigures(),
          ],
        ),
      ),
    ),
  );
}
