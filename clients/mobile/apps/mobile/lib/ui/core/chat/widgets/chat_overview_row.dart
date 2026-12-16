import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/pressable/canopy_pressable.dart';
import 'package:mobile/core/design-system/spinner/canopy_working_dots.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/dimens.dart';
import 'package:mobile/ui/core/typography.dart';

/// Chat title and desktop-owned activity shared by both computer connections:
/// working dots while its agent works, and a strong title with the unread
/// dot until it is read.
class ChatOverviewRow extends StatelessWidget {
  const ChatOverviewRow({
    super.key,
    required this.title,
    this.unread = false,
    this.working = false,
    this.archived = false,
    this.onTap,
    this.onLongPress,
  });
  final String title;
  final bool unread, working, archived;
  final VoidCallback? onTap, onLongPress;

  /// A read row's title; unread rows use [AppTypography.strongTitle], which
  /// has the same metrics, so a row never moves when it is read.
  static final titleStyle = AppTypography.emphasis.copyWith(
    fontSize: 15,
    height: 20 / 15,
  );

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return CanopyPressable(
      onTap: onTap,
      onLongPress: onLongPress,
      pressedScale: 0.99,
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: 48),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(
            AppDimens.navRowLeadingInset,
            12,
            16,
            12,
          ),
          child: Row(
            spacing: 8,
            children: [
              Expanded(
                child: Text(
                  title,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: (unread ? AppTypography.strongTitle : titleStyle)
                      .copyWith(color: colors.foreground),
                ),
              ),
              if (working)
                const Tooltip(
                  message: 'Working',
                  child: CanopyWorkingDots(
                    key: ValueKey('standalone-chat-working'),
                  ),
                ),
              if (unread)
                Tooltip(
                  message: 'Unread',
                  child: Container(
                    width: 8,
                    height: 8,
                    decoration: BoxDecoration(
                      color: colors['fg-accent'],
                      shape: BoxShape.circle,
                    ),
                  ),
                ),
              if (archived)
                Text(
                  'Archived',
                  style: Theme.of(context).textTheme.labelSmall?.copyWith(
                    color: colors.foregroundSecondary,
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}
