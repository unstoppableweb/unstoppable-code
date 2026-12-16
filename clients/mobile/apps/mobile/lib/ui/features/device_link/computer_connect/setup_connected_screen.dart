import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/orchestrator_name.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/workspaces/project_tint.dart';
import 'account_model.dart';

/// Opens [SetupConnectedScreen] over the whole app once first setup has
/// paired [computerName]. Home is already behind it; Go to Home closes it.
void showSetupConnected(
  NavigatorState navigator, {
  required ComputerAccountModel account,
  required String computerName,
}) => unawaited(
  navigator.push(
    PageRouteBuilder<void>(
      pageBuilder: (_, _, _) =>
          SetupConnectedScreen(account: account, computerName: computerName),
      transitionsBuilder: (context, animation, _, child) =>
          FadeTransition(opacity: animation, child: child),
    ),
  ),
);

/// The end of first setup: the computer is connected, and what the phone
/// can now do with it.
class SetupConnectedScreen extends StatefulWidget {
  const SetupConnectedScreen({
    super.key,
    required this.account,
    required this.computerName,
  });

  final ComputerAccountModel account;
  final String computerName;

  @override
  State<SetupConnectedScreen> createState() => _SetupConnectedScreenState();
}

class _SetupConnectedScreenState extends State<SetupConnectedScreen> {
  @override
  void initState() {
    super.initState();
    unawaited(AppHaptic.success.play());
  }

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final sessions = widget.account.sessions;
    return Scaffold(
      backgroundColor: colors.background,
      body: SafeArea(
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 480),
            child: CustomScrollView(
              slivers: [
                SliverPadding(
                  padding: const EdgeInsets.fromLTRB(24, 32, 24, 16),
                  sliver: SliverFillRemaining(
                    hasScrollBody: false,
                    child: ListenableBuilder(
                      // The Orchestrator's name arrives with the computer's
                      // hello, after the connection opens.
                      listenable: Listenable.merge([widget.account, sessions]),
                      builder: (context, _) => _content(
                        context,
                        orchestrator: orchestratorDisplayName(
                          sessions.selected?.chats.connection.orchestratorName,
                        ),
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _content(BuildContext context, {required String orchestrator}) {
    final colors = AppColors.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const Spacer(),
        const Center(child: _SuccessMark()),
        const SizedBox(height: 28),
        Semantics(
          header: true,
          liveRegion: true,
          child: Text(
            'Connected to ${widget.computerName}',
            textAlign: TextAlign.center,
            style: AppTypography.largeTitle.copyWith(color: colors.foreground),
          ),
        ),
        const SizedBox(height: 10),
        Text(
          'This computer reconnects on its own while the desktop app is '
          'running.',
          textAlign: TextAlign.center,
          style: AppTypography.bodyLarge.copyWith(
            color: colors.foregroundSecondary,
          ),
        ),
        const SizedBox(height: 32),
        _Feature(
          glyph: CanopyGlyph.raisedHand,
          ink: colors['fg-attention'],
          label: 'Answer agents when they need you',
        ),
        _Feature(
          glyph: CanopyGlyph.folders,
          ink: colors.accent,
          label: 'Follow every project and worktree',
        ),
        _Feature(
          glyph: CanopyGlyph.microphone,
          ink: colors['fg-special'],
          label: 'Talk to $orchestrator with voice',
        ),
        const Spacer(flex: 2),
        const SizedBox(height: 24),
        CanopyButton(
          key: const ValueKey('setup-connected-home'),
          label: 'Go to Home',
          expand: true,
          onPressed: () => Navigator.of(context).pop(),
        ),
      ],
    );
  }
}

class _Feature extends StatelessWidget {
  const _Feature({required this.glyph, required this.ink, required this.label});
  final CanopyGlyph glyph;
  final Color ink;
  final String label;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 6),
    child: Row(
      children: [
        ProjectGlyphTile(glyph: glyph, tint: ProjectTint.of(context, ink)),
        const SizedBox(width: 14),
        Expanded(
          child: Text(
            label,
            style: AppTypography.bodyLarge.copyWith(
              color: AppColors.of(context).foreground,
            ),
          ),
        ),
      ],
    ),
  );
}

/// A check in the positive role that springs in, with two rings spreading
/// out behind it once. Under Reduce Motion it is simply there.
class _SuccessMark extends StatelessWidget {
  const _SuccessMark();

  static const double _size = 132;
  static const double _disc = 72;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final positive = colors['fg-positive'];
    final reduced = AppMotion.reduced(context);
    return ExcludeSemantics(
      child: TweenAnimationBuilder<double>(
        tween: Tween(begin: reduced ? 1 : 0, end: 1),
        duration: reduced ? Duration.zero : const Duration(milliseconds: 900),
        builder: (context, t, _) {
          // The check lands in the first half; the rings spread after it.
          final scale = AppMotion.spring.transform((t * 1.8).clamp(0, 1));
          final spread = Curves.easeOut.transform(t);
          return SizedBox.square(
            dimension: _size,
            child: Stack(
              alignment: Alignment.center,
              children: [
                for (final (reach, alpha) in const [(1.0, 0.18), (0.78, 0.32)])
                  _Ring(
                    diameter: _disc + (_size * reach - _disc) * spread,
                    color: positive.withValues(alpha: alpha * spread),
                  ),
                Transform.scale(
                  scale: scale,
                  child: DecoratedBox(
                    decoration: BoxDecoration(
                      color: colors['bg-positive'],
                      shape: BoxShape.circle,
                    ),
                    child: SizedBox.square(
                      dimension: _disc,
                      child: Center(
                        child: CanopyIcon(
                          glyph: CanopyGlyph.checkmark1,
                          size: 32,
                          tint: colors.onAccent,
                        ),
                      ),
                    ),
                  ),
                ),
              ],
            ),
          );
        },
      ),
    );
  }
}

class _Ring extends StatelessWidget {
  const _Ring({required this.diameter, required this.color});
  final double diameter;
  final Color color;

  @override
  Widget build(BuildContext context) => DecoratedBox(
    decoration: BoxDecoration(
      shape: BoxShape.circle,
      border: Border.all(color: color, width: 2),
    ),
    child: SizedBox.square(dimension: diameter),
  );
}
