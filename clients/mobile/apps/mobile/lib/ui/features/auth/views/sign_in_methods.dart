import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:mobile/data/models/social_provider.dart';
import 'package:mobile/ui/features/auth/view_models/auth_view_model.dart';
import 'package:mobile/ui/features/auth/views/email_sign_in_entry.dart';
import 'package:mobile/ui/features/auth/views/social_sign_in_buttons.dart';
import 'package:provider/provider.dart';

/// The sign-in methods this server offers on this device: the provider
/// buttons and the email entry (CAN-8123). Shared by the sign-in screen and
/// the screen a guest signs in from. Every provider shows until the probe
/// answers; when nothing is left, one line says so instead of an empty screen.
class SignInMethods extends StatelessWidget {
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
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final options = context.watch<AuthViewModel>().signInOptions;
    final isIOS = defaultTargetPlatform == TargetPlatform.iOS;
    final providers = options.visibleProviders(isIOS: isIOS);
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (options.hasNoMethod(isIOS: isIOS))
          Text(
            'This server has no sign-in method this app supports.',
            key: const Key('signInNoMethod'),
            style: theme.textTheme.bodyMedium?.copyWith(
              color: theme.colorScheme.onSurfaceVariant,
            ),
            textAlign: TextAlign.center,
          ),
        SocialSignInButtons(
          providers: providers,
          enabled: enabled,
          onSocial: onSocial,
          onApple: onApple,
        ),
        // Mounted even when hidden: it runs the probe.
        EmailSignInEntry(enabled: enabled, topGap: providers.isEmpty ? 0 : 12),
      ],
    );
  }
}
