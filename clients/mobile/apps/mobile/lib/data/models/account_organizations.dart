import 'package:mobile/data/protocol/generated/organization.dart';

final class AccountOrganizations {
  const AccountOrganizations({
    this.organizations = const [],
    this.personalOrganizationId,
  });

  final List<OrganizationSummary> organizations;

  final String? personalOrganizationId;
}
