import 'package:mobile/data/models/social_provider.dart';

/// The copy shown wherever closed sign-up refuses a new account (CAN-8123).
const String signUpClosedMessage =
    'Sign-up is by invitation. Open your invite link in a browser to create '
    'your account, then sign in here.';

/// What the server's sign-in probe (`GET /api/mobile/email-auth`) says this
/// app may offer (CAN-8123).
final class SignInOptions {
  const SignInOptions({
    required this.emailEnabled,
    required this.providers,
    required this.signUpClosed,
  });

  /// An older server, a failed probe, or a probe still in flight: email off,
  /// every provider shown, sign-up open. Today's behavior.
  static const unknown = SignInOptions(
    emailEnabled: false,
    providers: null,
    signUpClosed: false,
  );

  /// Parses the probe body. A `providers` or `signUpClosed` of the wrong type
  /// counts as missing, so it never costs `enabled`. Unknown ids are ignored.
  factory SignInOptions.fromProbe(Map<String, dynamic> body) {
    final rawProviders = body['providers'];
    return SignInOptions(
      emailEnabled: body['enabled'] == true,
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

  /// The providers the server offers, or null when it didn't say. Empty means
  /// the server offers none.
  final Set<SocialProvider>? providers;

  /// Whether new accounts need an invite (`CANOPY_SIGN_UP=closed`).
  final bool signUpClosed;

  /// The provider buttons to show, in display order. Apple is native and
  /// iOS-only, so it shows only on iOS and only when offered.
  List<SocialProvider> visibleProviders({required bool isIOS}) => [
    for (final provider in SocialProvider.values)
      if ((provider != SocialProvider.apple || isIOS) &&
          (providers?.contains(provider) ?? true))
        provider,
  ];

  /// True once the server has answered and this device has nothing to show.
  bool hasNoMethod({required bool isIOS}) =>
      providers != null &&
      !emailEnabled &&
      visibleProviders(isIOS: isIOS).isEmpty;
}
