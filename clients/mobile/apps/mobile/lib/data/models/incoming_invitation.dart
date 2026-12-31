import 'package:mobile/data/protocol/generated/organization.dart';

class IncomingInvitation {
  const IncomingInvitation({
    required this.id,
    required this.organizationName,
    required this.role,
    this.enforcedSettings,
    this.prohibitedSettings,
    this.organizationTeamName,
    this.inviterName,
    this.expiresAt,
  });

  final String id;
  final String organizationName;
  final String? organizationTeamName;
  final OrganizationRole role;

  final EnforcedSyncScopes? enforcedSettings;

  final EnforcedSyncScopes? prohibitedSettings;

  final String? inviterName;

  final String? expiresAt;

  factory IncomingInvitation.fromJson(Map<String, dynamic> json) {
    final enforced = _parseEnforcedSettings(json['enforcedSettings']);
    return IncomingInvitation(
      id: json['id'] as String,
      organizationName: json['organizationName'] as String,
      role: OrganizationRole.fromWire(json['role'] as String),
      enforcedSettings: enforced.requiredScopes,
      prohibitedSettings: enforced.prohibitedScopes,
      organizationTeamName: json['organizationTeamName'] as String?,
      inviterName: json['invitedByName'] as String?,
      expiresAt: json['expiresAt'] as String?,
    );
  }
}

typedef _ParsedEnforcedSettings = ({
  EnforcedSyncScopes? requiredScopes,
  EnforcedSyncScopes? prohibitedScopes,
});

_ParsedEnforcedSettings _parseEnforcedSettings(Object? raw) {
  if (raw is! List<dynamic>) {
    return (requiredScopes: null, prohibitedScopes: null);
  }

  var requiredMetadata = false;
  var requiredPlans = false;
  var requiredSummaries = false;
  var requiredTranscripts = false;
  var blockedMetadata = false;
  var blockedPlans = false;
  var blockedSummaries = false;
  var blockedTranscripts = false;

  for (final orgSettings in raw) {
    if (orgSettings is! Map<String, dynamic>) continue;
    final policies = orgSettings['policies'];
    if (policies is! List<dynamic>) continue;
    for (final policy in policies) {
      if (policy is! Map<String, dynamic>) continue;
      if (policy['kind'] != 'telemetry-sync') continue;

      final scopes = policy['scopes'];
      if (scopes is Map<String, dynamic>) {
        requiredMetadata = requiredMetadata || scopes['metadata'] == true;
        requiredPlans = requiredPlans || scopes['plans'] == true;
        requiredSummaries = requiredSummaries || scopes['summaries'] == true;
        requiredTranscripts =
            requiredTranscripts || scopes['transcripts'] == true;
      }

      final prohibited = policy['prohibitedScopes'];
      if (prohibited is Map<String, dynamic>) {
        blockedMetadata = blockedMetadata || prohibited['metadata'] == true;
        blockedPlans = blockedPlans || prohibited['plans'] == true;
        blockedSummaries = blockedSummaries || prohibited['summaries'] == true;
        blockedTranscripts =
            blockedTranscripts || prohibited['transcripts'] == true;
      }
    }
  }

  if (blockedMetadata) requiredMetadata = false;
  if (blockedPlans) requiredPlans = false;
  if (blockedSummaries) requiredSummaries = false;
  if (blockedTranscripts) requiredTranscripts = false;

  final anyRequired =
      requiredMetadata ||
      requiredPlans ||
      requiredSummaries ||
      requiredTranscripts;
  final anyBlocked =
      blockedMetadata || blockedPlans || blockedSummaries || blockedTranscripts;

  return (
    requiredScopes: anyRequired
        ? EnforcedSyncScopes(
            metadata: _flag(requiredMetadata),
            plans: _flag(requiredPlans),
            summaries: _flag(requiredSummaries),
            transcripts: _flag(requiredTranscripts),
          )
        : null,
    prohibitedScopes: anyBlocked
        ? EnforcedSyncScopes(
            metadata: _flag(blockedMetadata),
            plans: _flag(blockedPlans),
            summaries: _flag(blockedSummaries),
            transcripts: _flag(blockedTranscripts),
          )
        : null,
  );
}

bool? _flag(bool on) => on ? true : null;
