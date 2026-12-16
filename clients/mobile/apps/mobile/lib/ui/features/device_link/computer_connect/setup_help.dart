import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/brand/brand.g.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/desktop_app_link.dart';
import 'package:mobile/ui/core/external_links.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:provider/provider.dart';

/// The desktop's Settings, Remote Control switch, word for word
/// (`ALLOW_INCOMING_LABEL` in the desktop's `remote-access-copy.ts`).
const _allowIncomingLabel = 'Allow your other devices to control this computer';

/// What a person does on the desktop before a computer appears.
const _setupSteps = [
  'Open ${Brand.productDisplayName} on your computer',
  'In the settings menu, open Remote Control and turn on '
      '"$_allowIncomingLabel"',
  'Sign in with this account on both devices',
];

/// "Not seeing your computer?": the setup steps, folded away until asked
/// for, so they help without crowding the search.
class SetupHelpCard extends StatefulWidget {
  const SetupHelpCard({super.key});

  @override
  State<SetupHelpCard> createState() => _SetupHelpCardState();
}

class _SetupHelpCardState extends State<SetupHelpCard> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return CanopyCard(
      key: const ValueKey('computer-connect-help'),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Semantics(
            expanded: _open,
            child: InkWell(
              onTap: () => setState(() => _open = !_open),
              child: ConstrainedBox(
                constraints: const BoxConstraints(minHeight: 52),
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  child: Row(
                    children: [
                      CanopyIcon(
                        glyph: CanopyGlyph.circleQuestionmark,
                        size: 20,
                        tint: colors.foregroundSecondary,
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: Text(
                          'Not seeing your computer?',
                          style: AppTypography.strongTitle.copyWith(
                            color: colors.foreground,
                          ),
                        ),
                      ),
                      AnimatedRotation(
                        turns: _open ? 0.5 : 0,
                        duration: AppMotion.reduced(context)
                            ? Duration.zero
                            : AppMotion.standard,
                        child: CanopyIcon(
                          glyph: CanopyGlyph.chevronDownMedium,
                          size: 20,
                          tint: colors.foregroundSecondary,
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
          AnimatedSize(
            duration: AppMotion.reduced(context)
                ? Duration.zero
                : AppMotion.standard,
            curve: AppMotion.ease,
            alignment: Alignment.topCenter,
            child: _open
                ? Padding(
                    padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        const SetupSteps(steps: _setupSteps),
                        const SizedBox(height: 4),
                        Wrap(
                          spacing: 8,
                          children: [
                            CanopyButton(
                              key: const ValueKey('computer-connect-download'),
                              label: 'Download the desktop app',
                              glyph: CanopyGlyph.squareArrowTopRight,
                              variant: CanopyButtonVariant.inline,
                              onPressed: () => unawaited(
                                openExternalUrl(desktopDownloadUrl()),
                              ),
                            ),
                            const SetupSourceLink(),
                          ],
                        ),
                      ],
                    ),
                  )
                : const SizedBox(width: double.infinity),
          ),
        ],
      ),
    );
  }
}

/// Numbered steps, each a circled number beside its sentence.
class SetupSteps extends StatelessWidget {
  const SetupSteps({super.key, required this.steps, this.first = 1});
  final List<String> steps;

  /// The number of the first step, when a list continues another.
  final int first;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (final (index, step) in steps.indexed)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 5),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                DecoratedBox(
                  decoration: BoxDecoration(
                    color: colors['bg-accent-muted'],
                    shape: BoxShape.circle,
                  ),
                  child: SizedBox.square(
                    dimension: 24,
                    child: Center(
                      child: Text(
                        '${first + index}',
                        style: AppTypography.compactLabel.copyWith(
                          color: colors['fg-accent'],
                        ),
                      ),
                    ),
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Padding(
                    padding: const EdgeInsets.only(top: 2),
                    child: Text(
                      step,
                      style: AppTypography.body.copyWith(
                        color: colors.foreground,
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }
}

/// A search came back empty: one path for people who already run the
/// desktop app (turn on Remote Control), one for people who don't (send the
/// download to the computer).
class SetupNoneFound extends StatelessWidget {
  const SetupNoneFound({super.key});

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final prompt = context.read<DesktopAppLink?>();
    return Column(
      key: const ValueKey('computer-connect-none-found'),
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _ChoiceCard(
          glyph: CanopyGlyph.macbook,
          title: 'I have the desktop app',
          children: [
            const SetupSteps(
              steps: [
                'Open ${Brand.productDisplayName} on your computer. In the '
                    'settings menu, open Remote Control and turn this on:',
              ],
            ),
            const SizedBox(height: 6),
            const _RemoteControlSketch(),
            const SizedBox(height: 6),
            const SetupSteps(
              first: 2,
              steps: ['Sign in with this account on both devices'],
            ),
          ],
        ),
        const SizedBox(height: 12),
        _ChoiceCard(
          glyph: CanopyGlyph.monitorDown,
          title: 'I need the desktop app',
          children: [
            Text(
              'It runs on your computer. Send yourself the link to open '
              'there.',
              style: AppTypography.body.copyWith(
                color: colors.foregroundSecondary,
              ),
            ),
            const SizedBox(height: 8),
            if (prompt == null)
              Align(
                alignment: AlignmentDirectional.centerStart,
                child: CanopyButton(
                  key: const ValueKey('computer-connect-download'),
                  label: 'Download the desktop app',
                  glyph: CanopyGlyph.squareArrowTopRight,
                  variant: CanopyButtonVariant.inline,
                  onPressed: () =>
                      unawaited(openExternalUrl(desktopDownloadUrl())),
                ),
              )
            else
              Wrap(
                spacing: 8,
                children: [
                  Builder(
                    builder: (buttonContext) => CanopyButton(
                      key: const ValueKey('computer-connect-send-link'),
                      label: 'Send link',
                      glyph: CanopyGlyph.shareAndroid,
                      variant: CanopyButtonVariant.inline,
                      onPressed: () => unawaited(
                        prompt.shareLink(origin: _globalRectOf(buttonContext)),
                      ),
                    ),
                  ),
                  CanopyButton(
                    key: const ValueKey('computer-connect-copy-link'),
                    label: 'Copy',
                    glyph: CanopyGlyph.squareBehindSquare1,
                    variant: CanopyButtonVariant.inline,
                    foregroundColor: colors.foreground,
                    onPressed: () => unawaited(prompt.copyLink(context)),
                  ),
                ],
              ),
          ],
        ),
      ],
    );
  }

  static Rect? _globalRectOf(BuildContext context) {
    final box = context.findRenderObject();
    if (box is! RenderBox || !box.hasSize) return null;
    return box.localToGlobal(Offset.zero) & box.size;
  }
}

/// Where to build the desktop app instead: its source on GitHub.
class SetupSourceLink extends StatelessWidget {
  const SetupSourceLink({super.key});

  @override
  Widget build(BuildContext context) => CanopyButton(
    key: const ValueKey('computer-connect-github'),
    label: 'View on GitHub',
    glyph: CanopyGlyph.github,
    variant: CanopyButtonVariant.inline,
    foregroundColor: AppColors.of(context).foregroundSecondary,
    onPressed: () => unawaited(openExternalUrl(sourceRepositoryUrl)),
  );
}

class _ChoiceCard extends StatelessWidget {
  const _ChoiceCard({
    required this.glyph,
    required this.title,
    required this.children,
  });
  final CanopyGlyph glyph;
  final String title;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return CanopyCard(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 14, 16, 10),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                CanopyIcon(glyph: glyph, size: 20, tint: colors.foreground),
                const SizedBox(width: 10),
                Expanded(
                  child: Semantics(
                    header: true,
                    child: Text(
                      title,
                      style: AppTypography.sectionHeading.copyWith(
                        color: colors.foreground,
                      ),
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 10),
            ...children,
          ],
        ),
      ),
    );
  }
}

/// The desktop's Remote Control switch, drawn dark and turned on, labeled
/// with the desktop's own words. Decoration: the step above says it.
class _RemoteControlSketch extends StatelessWidget {
  const _RemoteControlSketch();

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    // Dark in both themes, like the desktop's own dark settings: the page's
    // ink inverted in light mode, the deepest surface with an edge in dark.
    final dark = Theme.of(context).brightness == Brightness.dark;
    final ink = dark ? colors.foreground : colors.background;
    return ExcludeSemantics(
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: dark ? colors.background : colors.foreground,
          borderRadius: BorderRadius.circular(AppRadii.lg),
          border: dark ? Border.all(color: colors.border) : null,
        ),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(14, 10, 12, 12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                'REMOTE CONTROL',
                style: AppTypography.overline.copyWith(
                  color: ink.withValues(alpha: 0.6),
                ),
              ),
              const SizedBox(height: 8),
              Row(
                children: [
                  Expanded(
                    child: Text(
                      _allowIncomingLabel,
                      style: AppTypography.bodySmall.copyWith(color: ink),
                    ),
                  ),
                  const SizedBox(width: 12),
                  // A switch, on.
                  DecoratedBox(
                    decoration: BoxDecoration(
                      color: colors.accent,
                      borderRadius: BorderRadius.circular(AppRadii.full),
                    ),
                    child: SizedBox(
                      width: 36,
                      height: 20,
                      child: Align(
                        alignment: Alignment.centerRight,
                        child: Padding(
                          padding: const EdgeInsets.all(2),
                          child: DecoratedBox(
                            decoration: BoxDecoration(
                              color: colors.onAccent,
                              shape: BoxShape.circle,
                            ),
                            child: const SizedBox.square(dimension: 16),
                          ),
                        ),
                      ),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}
