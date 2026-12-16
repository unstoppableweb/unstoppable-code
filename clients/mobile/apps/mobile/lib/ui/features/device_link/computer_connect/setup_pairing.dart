import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/spinner/comet_spinner.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';
import 'account_model.dart';

/// Approval stays attached to the computer whose identity is being checked:
/// the code in large tiles, a sketch of the prompt the computer shows with
/// the same code, and what to compare. [SetupPairingStatus] goes below it.
class SetupPairing extends StatelessWidget {
  const SetupPairing({super.key, required this.row});
  final SetupRow row;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final code = row.pairingCode ?? '';
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        PairingCodeTiles(code: code),
        const SizedBox(height: 28),
        _ApprovalSketch(name: row.name, code: code),
        const SizedBox(height: 20),
        Text(
          'Approve on your computer only if both codes match. You only need '
          'to do this once.',
          textAlign: TextAlign.center,
          style: AppTypography.body.copyWith(color: colors.foregroundSecondary),
        ),
      ],
    );
  }
}

/// The computer's own status while it waits for approval, and the way out.
class SetupPairingStatus extends StatelessWidget {
  const SetupPairingStatus({
    super.key,
    required this.row,
    required this.onCancel,
  });
  final SetupRow row;
  final VoidCallback onCancel;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Semantics(
          liveRegion: true,
          child: Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              const LoadingSpinner(size: 14),
              const SizedBox(width: 8),
              Flexible(
                child: Text(
                  row.label,
                  style: AppTypography.body.copyWith(
                    color: colors.foregroundSecondary,
                  ),
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: 4),
        CanopyButton(
          label: 'Cancel',
          semanticsLabel: 'Cancel connection to ${row.name}',
          variant: CanopyButtonVariant.inline,
          expand: true,
          foregroundColor: colors.foreground,
          onPressed: onCancel,
        ),
      ],
    );
  }
}

/// The pairing code as one large tile per character, split into its groups
/// (the core spaces the six-character code as `ABC DEF`).
class PairingCodeTiles extends StatelessWidget {
  const PairingCodeTiles({super.key, required this.code});
  final String code;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final groups = code.split(' ').where((group) => group.isNotEmpty);
    return Semantics(
      key: const ValueKey('computer-connect-code'),
      label: 'Pairing code ${code.split('').join(' ')}',
      child: ExcludeSemantics(
        child: FittedBox(
          fit: BoxFit.scaleDown,
          child: Row(
            mainAxisSize: MainAxisSize.min,
            spacing: 18,
            children: [
              for (final group in groups)
                Row(
                  mainAxisSize: MainAxisSize.min,
                  spacing: 6,
                  children: [
                    for (final character in group.split(''))
                      DecoratedBox(
                        decoration: BoxDecoration(
                          color: colors.surfaceRaised,
                          borderRadius: BorderRadius.circular(AppRadii.lg),
                          border: Border.all(color: colors.border),
                          boxShadow: CanopyCard.shadow(context),
                        ),
                        child: SizedBox(
                          width: 44,
                          height: 56,
                          child: Center(
                            child: Text(
                              character,
                              style: TextStyle(
                                fontFamily: AppTypography.monoFamily,
                                fontSize: 28,
                                height: 1,
                                fontWeight: FontWeight.w600,
                                fontVariations: const [
                                  FontVariation('wght', 600),
                                ],
                                color: colors.foreground,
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

/// A small sketch of the approval prompt on the computer: its name, the same
/// code, and the prompt's own Deny and Allow (`IncomingPairingRequest.tsx`)
/// with Allow highlighted. Decoration only.
class _ApprovalSketch extends StatelessWidget {
  const _ApprovalSketch({required this.name, required this.code});
  final String name;
  final String code;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    Widget chip(String label, {required bool highlighted}) => DecoratedBox(
      decoration: BoxDecoration(
        color: highlighted ? colors.accent : colors.surfaceRaised,
        borderRadius: BorderRadius.circular(AppRadii.md),
        border: highlighted ? null : Border.all(color: colors.border),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 5),
        child: Text(
          label,
          style: AppTypography.bodySmall.copyWith(
            color: highlighted ? colors.onAccent : colors.foreground,
          ),
        ),
      ),
    );
    return ExcludeSemantics(
      child: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 280),
          child: DecoratedBox(
            decoration: BoxDecoration(
              color: colors.surface,
              borderRadius: BorderRadius.circular(AppRadii.lg),
              border: Border.all(color: colors.border),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                // The window's title bar, with the computer's name.
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 10,
                    vertical: 6,
                  ),
                  decoration: BoxDecoration(
                    border: Border(bottom: BorderSide(color: colors.border)),
                  ),
                  child: Row(
                    children: [
                      CanopyIcon(
                        glyph: CanopyGlyph.macbook,
                        size: 14,
                        tint: colors.foregroundSecondary,
                      ),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Text(
                          name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: AppTypography.bodySmall.copyWith(
                            color: colors.foregroundSecondary,
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
                Padding(
                  padding: const EdgeInsets.all(12),
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(
                          code,
                          maxLines: 1,
                          style: AppTypography.code.copyWith(
                            fontSize: 16,
                            color: colors.foreground,
                          ),
                        ),
                      ),
                      chip('Deny', highlighted: false),
                      const SizedBox(width: 6),
                      chip('Allow', highlighted: true),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
