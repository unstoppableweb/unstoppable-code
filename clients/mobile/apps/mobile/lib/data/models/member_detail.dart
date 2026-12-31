import 'package:mobile/data/protocol/generated/usage.dart';

class MemberListPage<T> {
  const MemberListPage({required this.items, required this.nextCursor});

  final List<T> items;

  final String? nextCursor;
}

class MemberSharedPlan {
  const MemberSharedPlan({
    required this.id,
    required this.title,
    required this.shareScope,
    required this.ownerType,
    this.ownerName,
    required this.createdAt,
    required this.updatedAt,
  });

  final String id;
  final String title;

  final String shareScope;

  final String ownerType;

  final String? ownerName;
  final String createdAt;
  final String updatedAt;

  factory MemberSharedPlan.fromJson(Map<String, dynamic> json) {
    final owner = json['owner'];
    final ownerMap = owner is Map<String, dynamic>
        ? owner
        : const <String, dynamic>{};
    return MemberSharedPlan(
      id: _asString(json['id']),
      title: _asString(json['title']),
      shareScope: _asString(json['shareScope']),
      ownerType: _asString(ownerMap['type']),
      ownerName: _asOptionalString(ownerMap['name']),
      createdAt: _asString(json['createdAt']),
      updatedAt: _asString(json['updatedAt']),
    );
  }
}

class MemberApprovedPlan {
  const MemberApprovedPlan({
    required this.id,
    required this.title,
    this.reviewStatus,
    this.planVersion,
    required this.implementationStartedAt,
    required this.updatedAt,
  });

  final String id;
  final String title;

  final String? reviewStatus;
  final num? planVersion;

  final String implementationStartedAt;
  final String updatedAt;

  factory MemberApprovedPlan.fromJson(Map<String, dynamic> json) =>
      MemberApprovedPlan(
        id: _asString(json['id']),
        title: _asString(json['title']),
        reviewStatus: _asOptionalString(json['reviewStatus']),
        planVersion: json['planVersion'] is num
            ? json['planVersion'] as num
            : null,
        implementationStartedAt: _asString(json['implementationStartedAt']),
        updatedAt: _asString(json['updatedAt']),
      );
}

class MemberPipeline {
  const MemberPipeline({
    required this.id,
    required this.name,
    required this.description,
    required this.icon,
    required this.version,
    required this.shareScope,
    required this.ownerType,
    this.ownerName,
    required this.createdAt,
    required this.updatedAt,
  });

  final String id;
  final String name;
  final String description;
  final String icon;
  final String version;

  final String shareScope;

  final String ownerType;

  final String? ownerName;
  final String createdAt;
  final String updatedAt;

  factory MemberPipeline.fromJson(Map<String, dynamic> json) {
    final owner = json['owner'];
    final ownerMap = owner is Map<String, dynamic>
        ? owner
        : const <String, dynamic>{};
    return MemberPipeline(
      id: _asString(json['id']),
      name: _asString(json['name']),
      description: _asString(json['description']),
      icon: _asString(json['icon']),
      version: _asString(json['version']),
      shareScope: _asString(json['shareScope']),
      ownerType: _asString(ownerMap['type']),
      ownerName: _asOptionalString(ownerMap['name']),
      createdAt: _asString(json['createdAt']),
      updatedAt: _asString(json['updatedAt']),
    );
  }
}

class MemberDetailData {
  const MemberDetailData({
    required this.sharedPlans,
    required this.approvedPlans,
    required this.pipelines,
    this.usage,
  });

  final List<MemberSharedPlan> sharedPlans;
  final List<MemberApprovedPlan> approvedPlans;
  final List<MemberPipeline> pipelines;

  final TeamUsageResponse? usage;
}

String _asString(Object? value) => value is String ? value : '';

String? _asOptionalString(Object? value) => value is String ? value : null;
