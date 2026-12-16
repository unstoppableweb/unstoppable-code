import 'package:flutter/material.dart';
import 'package:flutter_svg/flutter_svg.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/data/models/social_provider.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/features/auth/view_models/sign_in_method_order.dart';
import 'package:sign_in_with_apple/sign_in_with_apple.dart';

/// One sign-in button: a provider (Unstoppable, Google, GitHub, Sign in with
/// Apple) or email. Shared by the sign-in screen and the screen a guest signs
/// in from (CAN-2872), so both offer the same methods the same way.
///
/// The [prominent] method is the screen's one filled action, drawn in the
/// inverse of the page (foreground on background) like the system's own
/// Sign in with Apple button; the others are raised outlines.
class SignInMethodButton extends StatelessWidget {
  const SignInMethodButton({
    super.key,
    required this.method,
    required this.prominent,
    required this.onPressed,
  });

  final SignInMethod method;
  final bool prominent;

  /// Null while a sign-in is in flight.
  final VoidCallback? onPressed;

  static const double height = 52;
  static const double _radius = AppRadii.xl;
  static const double _logoSize = 20;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final fill = prominent ? colors.foreground : colors.surfaceRaised;
    final label = prominent ? colors.background : colors.foreground;
    final style = FilledButton.styleFrom(
      minimumSize: const Size.fromHeight(height),
      backgroundColor: fill,
      foregroundColor: label,
      disabledBackgroundColor: fill.withValues(alpha: 0.5),
      disabledForegroundColor: label.withValues(alpha: 0.7),
      textStyle: AppTypography.strong.copyWith(fontSize: 16, height: 24 / 16),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(_radius),
        side: prominent ? BorderSide.none : BorderSide(color: colors.border),
      ),
      elevation: 0,
      padding: const EdgeInsets.symmetric(horizontal: 16),
    );

    // Provider marks follow each provider's rules: Google's "G" stays full
    // color, GitHub's and Apple's monochrome marks take the label color.
    final (Key? key, String text, Widget logo) = switch (method.provider) {
      SocialProvider.unstoppable => (
        const Key('signInUnstoppable'),
        'Continue with Unstoppable',
        SvgPicture.asset(
          'assets/logos/unstoppable-domains.svg',
          height: _logoSize,
        ),
      ),
      SocialProvider.google => (
        null,
        'Continue with Google',
        SvgPicture.asset('assets/logos/google.svg', height: _logoSize),
      ),
      SocialProvider.github => (
        null,
        'Continue with GitHub',
        SvgPicture.asset(
          'assets/logos/github.svg',
          height: _logoSize,
          colorFilter: ColorFilter.mode(label, BlendMode.srcIn),
        ),
      ),
      // A custom Sign in with Apple button is permitted by Apple's HIG with
      // the Apple logo, approved wording and adequate size, all met here.
      SocialProvider.apple => (
        const Key('signInApple'),
        'Sign in with Apple',
        SizedBox(
          width: _logoSize * (25 / 31), // Apple logo aspect ratio
          height: _logoSize,
          child: CustomPaint(painter: AppleLogoPainter(color: label)),
        ),
      ),
      null => (
        const Key('signInEmail'),
        'Continue with email',
        CanopyIcon(glyph: CanopyGlyph.email1, size: _logoSize, tint: label),
      ),
    };

    final button = FilledButton(
      key: key,
      onPressed: onPressed,
      style: style,
      child: Row(
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          ExcludeSemantics(child: logo),
          const SizedBox(width: 12),
          Flexible(child: Text(text, textAlign: TextAlign.center)),
        ],
      ),
    );
    if (prominent) return button;
    return DecoratedBox(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(_radius),
        boxShadow: CanopyCard.shadow(context),
      ),
      child: button,
    );
  }
}
