library;

enum SpaceNotificationLevel {
  all('all'),
  attention('attention'),
  mute('mute');

  const SpaceNotificationLevel(this.wireValue);

  final String wireValue;

  static SpaceNotificationLevel? fromWire(Object? value) {
    for (final level in values) {
      if (level.wireValue == value) return level;
    }
    return null;
  }
}

class SpaceNotificationPolicy {
  const SpaceNotificationPolicy({
    required this.spaceId,
    required this.revision,
    required this.override,
    required this.writesEnabled,
  });

  final String spaceId;

  final int revision;

  final SpaceNotificationLevel? override;

  final bool writesEnabled;

  static SpaceNotificationPolicy? tryParse(Object? json) {
    if (json is! Map<String, dynamic>) return null;
    final spaceId = json['spaceId'];
    final revision = json['revision'];
    final rawOverride = json['override'];
    final override = SpaceNotificationLevel.fromWire(rawOverride);
    if (spaceId is! String || spaceId.isEmpty) return null;
    if (revision is! int || revision < 0) return null;
    if (rawOverride != null && override == null) return null;
    return SpaceNotificationPolicy(
      spaceId: spaceId,
      revision: revision,
      override: override,
      writesEnabled: json['writesEnabled'] == true,
    );
  }
}
