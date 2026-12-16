import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/workspaces/project_tint.dart';

/// Three cards fanned out on the welcome screen, each a feature the app has:
/// a question that needs the person, a project with chats working, and
/// voice. Illustration only, so screen readers hear one summary instead.
class WelcomePreview extends StatelessWidget {
  const WelcomePreview({super.key});

  static const double height = 150;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final status = colors['fg-attention'];
    return Semantics(
      label: 'Answer agents, follow projects and talk with voice',
      child: ExcludeSemantics(
        child: SizedBox(
          height: height,
          child: LayoutBuilder(
            builder: (context, constraints) {
              final maxWidth = constraints.maxWidth;
              final side = math.min(maxWidth * 0.5, 200.0);
              final center = math.min(maxWidth * 0.66, 250.0);
              Widget card({
                required double width,
                required double left,
                required double top,
                required double turns,
                required Widget child,
              }) => Positioned(
                left: left,
                top: top,
                width: width,
                child: Transform.rotate(
                  angle: turns * 2 * math.pi,
                  child: CanopyCard(
                    radius: AppRadii.xl,
                    child: Padding(
                      padding: const EdgeInsets.all(12),
                      child: child,
                    ),
                  ),
                ),
              );
              return Stack(
                clipBehavior: Clip.none,
                children: [
                  card(
                    width: side,
                    left: maxWidth - side,
                    top: 76,
                    turns: 0.014,
                    child: _Line(
                      tile: ProjectGlyphTile(
                        glyph: CanopyGlyph.microphone,
                        tint: ProjectTint.of(context, colors['fg-special']),
                      ),
                      title: 'Voice',
                      detail: 'Hands-free',
                    ),
                  ),
                  card(
                    width: side,
                    left: 0,
                    top: 80,
                    turns: -0.016,
                    child: _Line(
                      tile: ProjectGlyphTile(
                        glyph: CanopyGlyph.folder1,
                        tint: ProjectTint.of(context, colors.accent),
                      ),
                      title: 'Your projects',
                      detail: 'Chats working',
                    ),
                  ),
                  card(
                    width: center,
                    left: (maxWidth - center) / 2,
                    top: 0,
                    turns: -0.004,
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            CanopyIcon(
                              glyph: CanopyGlyph.raisedHand,
                              size: 14,
                              tint: status,
                            ),
                            const SizedBox(width: 6),
                            Text(
                              'NEEDS YOU',
                              style: AppTypography.overline.copyWith(
                                color: status,
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 6),
                        Text(
                          'An agent has a question',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: AppTypography.strongTitle.copyWith(
                            color: colors.foreground,
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
              );
            },
          ),
        ),
      ),
    );
  }
}

class _Line extends StatelessWidget {
  const _Line({required this.tile, required this.title, required this.detail});
  final Widget tile;
  final String title;
  final String detail;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Row(
      children: [
        tile,
        const SizedBox(width: 10),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                title,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: AppTypography.strongTitle.copyWith(
                  color: colors.foreground,
                ),
              ),
              Text(
                detail,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: AppTypography.bodySmall.copyWith(
                  color: colors.foregroundSecondary,
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }
}
