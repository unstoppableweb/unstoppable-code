import 'package:mobile/data/models/auth_user.dart';

final class AuthSession {
  const AuthSession({required this.token, required this.user});

  final String token;
  final AuthUser user;

  factory AuthSession.fromSignInJson(Map<String, dynamic> json) {
    final Object? token = json['token'];
    if (token is! String) {
      throw const FormatException(
        'Sign-in response is missing a valid "token" string.',
      );
    }
    final Object? user = json['user'];
    if (user is! Map<String, dynamic>) {
      throw const FormatException(
        'Sign-in response is missing a valid "user" object.',
      );
    }
    return AuthSession(token: token, user: AuthUser.fromJson(user));
  }
}
