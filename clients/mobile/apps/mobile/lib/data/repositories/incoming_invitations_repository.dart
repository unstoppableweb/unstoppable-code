import 'package:mobile/data/models/incoming_invitation.dart';
import 'package:mobile/data/protocol/generated/organization.dart';
import 'package:mobile/data/services/members_api_service.dart';

abstract interface class IncomingInvitationsRepository {
  Future<List<IncomingInvitation>> fetchIncomingInvitations();

  Future<void> respondToInvitation({
    required String inviteId,
    required bool accept,
  });
}

final class MockIncomingInvitationsRepository
    implements IncomingInvitationsRepository {
  MockIncomingInvitationsRepository({
    this.latency = const Duration(milliseconds: 400),
    List<IncomingInvitation>? incoming,
  }) : _incoming = [...(incoming ?? _sampleIncoming)];

  final Duration latency;
  final List<IncomingInvitation> _incoming;

  @override
  Future<List<IncomingInvitation>> fetchIncomingInvitations() async {
    await Future<void>.delayed(latency);
    return List.unmodifiable(_incoming);
  }

  @override
  Future<void> respondToInvitation({
    required String inviteId,
    required bool accept,
  }) async {
    await Future<void>.delayed(latency);
    _incoming.removeWhere((i) => i.id == inviteId);
  }
}

final class HttpIncomingInvitationsRepository
    implements IncomingInvitationsRepository {
  const HttpIncomingInvitationsRepository({required this.service});

  final MembersApiService service;

  @override
  Future<List<IncomingInvitation>> fetchIncomingInvitations() =>
      service.listIncomingInvitations();

  @override
  Future<void> respondToInvitation({
    required String inviteId,
    required bool accept,
  }) => service.respondToIncomingInvitation(inviteId: inviteId, accept: accept);
}

const List<IncomingInvitation> _sampleIncoming = [
  IncomingInvitation(
    id: 'incoming-1',
    organizationName: 'Globex Labs',
    organizationTeamName: 'Platform',
    role: OrganizationRole.member,
    inviterName: 'Dana Cruz',
    enforcedSettings: EnforcedSyncScopes(metadata: true, transcripts: true),
    prohibitedSettings: EnforcedSyncScopes(summaries: true),
    expiresAt: '2026-07-20T10:00:00.000Z',
  ),
];
