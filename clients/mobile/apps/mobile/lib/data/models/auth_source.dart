final class AuthSource {
  const AuthSource({
    required this.providerId,
    required this.accountId,
    required this.label,
    required this.linkedAt,
    required this.canUnlink,
  });

  final String providerId;

  final String accountId;

  final String label;

  final String linkedAt;

  final bool canUnlink;

  factory AuthSource.fromJson(Map<String, dynamic> json) => AuthSource(
    providerId: json['providerId'] as String? ?? '',
    accountId: json['accountId'] as String? ?? '',
    label: json['label'] as String? ?? '',
    linkedAt: json['linkedAt'] as String? ?? '',
    canUnlink: json['canUnlink'] as bool? ?? false,
  );

  AuthSource copyWith({
    String? providerId,
    String? accountId,
    String? label,
    String? linkedAt,
    bool? canUnlink,
  }) => AuthSource(
    providerId: providerId ?? this.providerId,
    accountId: accountId ?? this.accountId,
    label: label ?? this.label,
    linkedAt: linkedAt ?? this.linkedAt,
    canUnlink: canUnlink ?? this.canUnlink,
  );
}

final class AuthSourcesUser {
  const AuthSourcesUser({
    required this.name,
    required this.email,
    required this.twoFactorEnabled,
  });

  final String name;
  final String email;
  final bool twoFactorEnabled;

  factory AuthSourcesUser.fromJson(Map<String, dynamic> json) =>
      AuthSourcesUser(
        name: json['name'] as String? ?? '',
        email: json['email'] as String? ?? '',
        twoFactorEnabled: json['twoFactorEnabled'] as bool? ?? false,
      );
}

final class AuthSourcesResponse {
  const AuthSourcesResponse({required this.user, required this.sources});

  final AuthSourcesUser user;
  final List<AuthSource> sources;

  factory AuthSourcesResponse.fromJson(Map<String, dynamic> json) {
    final rawUser = json['user'];
    final rawSources = json['sources'];
    return AuthSourcesResponse(
      user: rawUser is Map<String, dynamic>
          ? AuthSourcesUser.fromJson(rawUser)
          : const AuthSourcesUser(name: '', email: '', twoFactorEnabled: false),
      sources: rawSources is List<dynamic>
          ? rawSources
                .whereType<Map<String, dynamic>>()
                .map(AuthSource.fromJson)
                .toList(growable: false)
          : const [],
    );
  }
}
