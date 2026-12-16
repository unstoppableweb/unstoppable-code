import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/dimens.dart';
import 'package:mobile/ui/core/initials.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/typography.dart';

/// Settings' identity card: the initials avatar with a pencil badge that
/// edits the display name, beside the name in a heavy title and the email.
class AccountProfileHeader extends StatelessWidget {
  const AccountProfileHeader({
    super.key,
    required this.name,
    required this.email,
    required this.onEdit,
  });

  final String name;
  final String email;
  final VoidCallback onEdit;

  static const double _avatarRadius = 30;
  static const double _badgeSize = 26;
  static const double _badgeGlyphSize = 16;

  /// The person's name leads the screen: heavier and larger than a section
  /// heading, but short of the large title so long names still fit.
  static final TextStyle _nameStyle = AppTypography.heavy.copyWith(
    fontSize: 22,
    height: 28 / 22,
    letterSpacing: -0.3,
  );

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return CanopyCard(
      child: Padding(
        padding: const EdgeInsets.all(AppDimens.padding16),
        child: Row(
          children: [
            // The avatar and badge form one edit target, larger than 48 dp.
            // Screen readers announce it as the Edit name button; the
            // initials and pencil are decoration.
            Semantics(
              container: true,
              button: true,
              child: Tooltip(
                message: 'Edit name',
                child: Material(
                  type: MaterialType.transparency,
                  child: InkWell(
                    customBorder: const CircleBorder(),
                    onTap: () {
                      unawaited(AppHaptic.selection.play());
                      onEdit();
                    },
                    child: ExcludeSemantics(
                      child: Stack(
                        children: [
                          CircleAvatar(
                            radius: _avatarRadius,
                            backgroundColor: colors['bg-accent-muted'],
                            child: Text(
                              initialsOf(name) ?? '?',
                              style: AppTypography.sectionHeading.copyWith(
                                color: colors['fg-accent'],
                              ),
                            ),
                          ),
                          PositionedDirectional(
                            end: 0,
                            bottom: 0,
                            child: Container(
                              width: _badgeSize,
                              height: _badgeSize,
                              alignment: Alignment.center,
                              decoration: BoxDecoration(
                                color: colors.surfaceRaised,
                                shape: BoxShape.circle,
                                border: Border.all(
                                  color: colors.border,
                                  width: AppDimens.border1,
                                ),
                                boxShadow: CanopyCard.shadow(context),
                              ),
                              child: CanopyIcon(
                                glyph: CanopyGlyph.pencil,
                                size: _badgeGlyphSize,
                                tint: colors.foreground,
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              ),
            ),
            const SizedBox(width: AppDimens.padding16),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    name,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: _nameStyle.copyWith(color: colors.foreground),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    email,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: AppTypography.body.copyWith(
                      color: colors.foregroundSecondary,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
