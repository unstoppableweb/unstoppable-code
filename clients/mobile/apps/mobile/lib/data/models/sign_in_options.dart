import 'package:mobile/data/models/social_provider.dart';

const String signUpClosedMessage =
    'Sign-up is by invitation. Open your invite link in a browser to create '
    'your account, then sign in here.';

const String signInOptionsFailedMessage =
    "Can't reach the server. Check your connection and try again.";

final class SignInOptions {
  const SignInOptions({
    required this.emailEnabled,
    required this.providers,
    required this.signUpClosed,
  });

  static const unknown = SignInOptions(
    emailEnabled: true,
    providers: null,
    signUpClosed: false,
  );

  static const withoutProbe = SignInOptions(
    emailEnabled: false,
    providers: null,
    signUpClosed: false,
  );

  factory SignInOptions.fromProbe(Map<String, dynamic> body) {
    final enabled = body['enabled'];
    if (enabled is! bool) {
      throw const FormatException('Expected the sign-in options');
    }
    final rawProviders = body['providers'];
    return SignInOptions(
      emailEnabled: enabled,
      providers: rawProviders is List
          ? {
              for (final provider in SocialProvider.values)
                if (rawProviders.contains(provider.wire)) provider,
            }
          : null,
      signUpClosed: body['signUpClosed'] == true,
    );
  }

  final bool emailEnabled;

  final Set<SocialProvider>? providers;

  final bool signUpClosed;

  List<SocialProvider> visibleProviders({required bool isIOS}) => [
    for (final provider in SocialProvider.values)
      if ((provider != SocialProvider.apple || isIOS) &&
          (providers?.contains(provider) ?? true))
        provider,
  ];

  bool hasNoMethod({required bool isIOS}) =>
      providers != null &&
      !emailEnabled &&
      visibleProviders(isIOS: isIOS).isEmpty;
}
