import 'package:mobile/data/models/auth_session.dart';

sealed class SocialSignInResult {
  const SocialSignInResult();
}

final class SocialSignInSuccess extends SocialSignInResult {
  const SocialSignInSuccess(this.session);

  final AuthSession session;
}

final class SocialSignInTwoFactorRequired extends SocialSignInResult {
  const SocialSignInTwoFactorRequired({
    required this.challenge,
    required this.verifier,
  });

  final String challenge;
  final String verifier;
}
