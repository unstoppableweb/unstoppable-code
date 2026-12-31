import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:mobile/config/app_config.dart';
import 'package:mobile/data/models/sign_in_options.dart';
import 'package:mobile/data/models/social_provider.dart';
import 'package:mobile/data/repositories/email_auth_repository.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/features/auth/view_models/auth_view_model.dart';
import 'package:mobile/ui/features/auth/view_models/sign_in_method_order.dart';
import 'package:mobile/ui/features/auth/views/auth_header.dart';
import 'package:mobile/ui/features/auth/views/email_auth_screen.dart';
import 'package:mobile/ui/features/auth/views/social_sign_in_buttons.dart';
import 'package:provider/provider.dart';

class SignInMethods extends StatefulWidget {
  const SignInMethods({
    super.key,
    required this.enabled,
    required this.onSocial,
    required this.onApple,
  });

  final bool enabled;
  final ValueChanged<SocialProvider> onSocial;
  final VoidCallback onApple;

  @override
  State<SignInMethods> createState() => _SignInMethodsState();
}

class _SignInMethodsState extends State<SignInMethods>
    with WidgetsBindingObserver {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    AppConfig.environmentListenable.addListener(_probe);
    _probe();
  }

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

  Future<void> _openEmail(EmailAuthRepository repository) async {
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => EmailAuthScreen(repository: repository),
      ),
    );
    if (mounted && !context.read<AuthViewModel>().emailEntryAvailable) _probe();
  }

  VoidCallback? _onPressed(AuthViewModel auth, SignInMethod method) {
    if (!widget.enabled) return null;
    return switch (method.provider) {
      SocialProvider.apple => widget.onApple,
      final SocialProvider provider => () => widget.onSocial(provider),
      null => switch (auth.emailAuthRepository) {
        final repository? => () => unawaited(_openEmail(repository)),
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
    final methods = arrangeSignInMethods(
      providers: options.visibleProviders(isIOS: isIOS),
      emailAvailable:
          auth.emailEntryAvailable && auth.emailAuthRepository != null,
      isIOS: isIOS,
    );

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (auth.signInOptionsFailed && auth.errorMessage == null)
          const Padding(
            padding: EdgeInsets.only(top: 12),
            child: AuthError(
              signInOptionsFailedMessage,
              key: Key('signInOptionsFailed'),
              textAlign: TextAlign.center,
            ),
          ),
        if (options.hasNoMethod(isIOS: isIOS)) ...[
          Text(
            'This server has no sign-in method this app supports.',
            key: const Key('signInNoMethod'),
            style: AppTypography.body.copyWith(
              color: colors.foregroundSecondary,
            ),
            textAlign: TextAlign.center,
          ),
          TextButton(onPressed: _probe, child: const Text('Try again')),
        ],
        for (final (index, method) in methods.indexed)
          Padding(
            padding: const EdgeInsets.only(top: 12),
            child: SignInMethodButton(
              method: method,
              prominent: index == 0,
              onPressed: _onPressed(auth, method),
            ),
          ),
      ],
    );
  }
}
