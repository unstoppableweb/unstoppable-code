import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:mobile/data/models/sign_in_options.dart';
import 'package:mobile/config/app_config.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/data/models/social_provider.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/features/auth/view_models/auth_view_model.dart';
import 'package:mobile/ui/features/auth/view_models/sign_in_method_order.dart';
import 'package:mobile/ui/features/auth/views/email_auth_screen.dart';
import 'package:mobile/ui/features/auth/views/social_sign_in_buttons.dart';
import 'package:provider/provider.dart';

/// The sign-in methods this server offers on this device: the provider
/// buttons and the email entry (CAN-8123). Shared by the sign-in screen and
/// the screen a guest signs in from. Every provider shows until the probe
/// answers; when nothing is left, one line says so instead of an empty screen.
///
/// The platform's provider leads as the one filled button; the next two
/// follow as outlines and any others wait behind More options (see
/// [arrangeSignInMethods]). A method the server doesn't offer never shows.
class SignInMethods extends StatefulWidget {
  const SignInMethods({
    super.key,
    required this.enabled,
    required this.onSocial,
    required this.onApple,
  });

  /// False while a sign-in is in flight.
  final bool enabled;
  final ValueChanged<SocialProvider> onSocial;
  final VoidCallback onApple;

  @override
  State<SignInMethods> createState() => _SignInMethodsState();
}

class _SignInMethodsState extends State<SignInMethods>
    with WidgetsBindingObserver {
  bool _showMore = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    AppConfig.environmentListenable.addListener(_probe);
    _probe();
  }

  /// Asks the server what it offers. A failed probe or an older server hides
  /// only the email entry, preserving social access.
  void _probe() {
    unawaited(context.read<AuthViewModel>().loadEmailEntry());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) _probe();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    AppConfig.environmentListenable.removeListener(_probe);
    super.dispose();
  }

  VoidCallback? _onPressed(AuthViewModel auth, SignInMethod method) {
    if (!widget.enabled) return null;
    return switch (method.provider) {
      SocialProvider.apple => widget.onApple,
      final SocialProvider provider => () => widget.onSocial(provider),
      null => switch (auth.emailAuthRepository) {
        final repository? => () => Navigator.of(context).push(
          MaterialPageRoute<void>(
            builder: (_) => EmailAuthScreen(
              repository: repository,
              signUpClosed: auth.signInOptions.signUpClosed,
            ),
          ),
        ),
        null => null,
      },
    };
  }

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final auth = context.watch<AuthViewModel>();
    final options = auth.signInOptions;
    final isIOS = defaultTargetPlatform == TargetPlatform.iOS;
    final arranged = arrangeSignInMethods(
      providers: options.visibleProviders(isIOS: isIOS),
      emailAvailable:
          auth.emailEntryAvailable && auth.emailAuthRepository != null,
      // The probe hasn't answered (or failed): email may still arrive.
      emailPending:
          auth.emailAuthRepository != null &&
          identical(options, SignInOptions.unknown),
      isIOS: isIOS,
    );
    final reduced = AppMotion.reduced(context);

    Widget button(SignInMethod method, {required bool prominent}) => Padding(
      padding: const EdgeInsets.only(top: 12),
      child: SignInMethodButton(
        method: method,
        prominent: prominent,
        onPressed: _onPressed(auth, method),
      ),
    );

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (options.hasNoMethod(isIOS: isIOS))
          Text(
            'This server has no sign-in method this app supports.',
            key: const Key('signInNoMethod'),
            style: AppTypography.body.copyWith(
              color: colors.foregroundSecondary,
            ),
            textAlign: TextAlign.center,
          ),
        for (final (index, method) in arranged.shown.indexed)
          button(method, prominent: index == 0),
        if (arranged.more.isNotEmpty)
          AnimatedSize(
            duration: reduced ? Duration.zero : AppMotion.standard,
            curve: AppMotion.ease,
            alignment: Alignment.topCenter,
            child: _showMore
                ? Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      for (final method in arranged.more)
                        button(method, prominent: false),
                    ],
                  )
                : Padding(
                    padding: const EdgeInsets.only(top: 4),
                    child: TextButton(
                      key: const Key('signInMoreOptions'),
                      onPressed: () => setState(() => _showMore = true),
                      style: TextButton.styleFrom(
                        minimumSize: const Size.fromHeight(48),
                        foregroundColor: colors.foregroundSecondary,
                        textStyle: AppTypography.sectionLabel,
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          const Text('More options'),
                          const SizedBox(width: 4),
                          ExcludeSemantics(
                            child: CanopyIcon(
                              glyph: CanopyGlyph.chevronDownSmall,
                              size: 16,
                              tint: colors.foregroundSecondary,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
          ),
      ],
    );
  }
}
