final class SharedLiveShare {
  const SharedLiveShare({
    required this.grantId,
    required this.title,
    required this.ownerName,
    required this.organizationName,
    required this.hostDeviceId,
    required this.cowork,
  });

  final String grantId;
  final String title;
  final String ownerName;

  final String? organizationName;

  final String hostDeviceId;

  final bool cowork;

  static SharedLiveShare? fromJson(Object? json) {
    if (json is! Map<String, dynamic>) return null;
    final grantId = json['grantId'];
    final title = json['title'];
    final hostDeviceId = json['hostDeviceId'];
    final owner = json['owner'];
    final organization = json['organization'];
    if (grantId is! String ||
        title is! String ||
        hostDeviceId is! String ||
        owner is! Map<String, dynamic>) {
      return null;
    }
    final ownerName = owner['name'];
    return SharedLiveShare(
      grantId: grantId,
      title: title,
      ownerName: ownerName is String ? ownerName : '',
      organizationName: organization is Map<String, dynamic>
          ? _text(organization['name'])
          : null,
      hostDeviceId: hostDeviceId,
      cowork: json['kind'] == 'coworkEntry',
    );
  }
}

String? _text(Object? value) => value is String ? value : null;
