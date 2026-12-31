library;

final class TwoFactorStatus {
  const TwoFactorStatus({
    required this.enabled,
    this.hasCredentialAuthSource = false,
  });

  final bool enabled;

  final bool hasCredentialAuthSource;

  factory TwoFactorStatus.fromAuthSourcesJson(Map<String, dynamic> json) {
    final user = json['user'];
    final enabled = user is Map<String, dynamic>
        ? user['twoFactorEnabled']
        : null;
    final sources = json['sources'];
    final hasCredentialAuthSource =
        sources is List &&
        sources.whereType<Map<String, dynamic>>().any(
          (source) => source['providerId'] == 'credential',
        );
    return TwoFactorStatus(
      enabled: enabled is bool ? enabled : false,
      hasCredentialAuthSource: hasCredentialAuthSource,
    );
  }
}

final class TwoFactorEnrollment {
  const TwoFactorEnrollment({
    required this.otpauthUri,
    required this.backupCodes,
  });

  final String otpauthUri;

  final List<String> backupCodes;

  String? get secret => Uri.tryParse(otpauthUri)?.queryParameters['secret'];

  factory TwoFactorEnrollment.fromJson(Map<String, dynamic> json) {
    final uri = json['totpURI'];
    if (uri is! String || uri.isEmpty) {
      throw const FormatException('Missing totpURI in enable response');
    }
    final rawCodes = json['backupCodes'];
    final codes = rawCodes is List
        ? rawCodes.whereType<String>().toList(growable: false)
        : const <String>[];
    return TwoFactorEnrollment(otpauthUri: uri, backupCodes: codes);
  }
}
