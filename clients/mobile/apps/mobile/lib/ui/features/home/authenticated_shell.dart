import 'package:flutter/widgets.dart';
import 'package:mobile/ui/core/artifacts/artifacts_scope.dart';
import 'package:mobile/ui/features/home/home_tab.dart';
import 'package:mobile/ui/features/home/views/no_organization_screen.dart';
import 'package:mobile/ui/features/home/views/organizations_unavailable_screen.dart';
import 'package:mobile/ui/features/members/views/members_screen.dart';

enum AuthenticatedShellMode {
  organization,

  personal,

  noOrganization,

  organizationsUnavailable,

  guest,
}

AuthenticatedShellMode resolveAuthenticatedShellMode({
  required bool hasApiConfig,
  bool isGuest = false,
  required String? orgId,
  required bool hasOrganizations,
  required bool hasPersonalOrganization,
  required bool organizationsLoadFailed,
}) {
  if (isGuest) return AuthenticatedShellMode.guest;
  if (!hasApiConfig || orgId != null) {
    return AuthenticatedShellMode.organization;
  }
  if (organizationsLoadFailed) {
    return AuthenticatedShellMode.organizationsUnavailable;
  }
  return hasOrganizations || hasPersonalOrganization
      ? AuthenticatedShellMode.personal
      : AuthenticatedShellMode.noOrganization;
}

List<HomeTab> homeTabsForShellMode(
  AuthenticatedShellMode mode, {
  bool artifacts = false,
}) {
  final tabs = switch (mode) {
    AuthenticatedShellMode.organization => organizationHomeTabs,
    AuthenticatedShellMode.personal => personalHomeTabs,
    AuthenticatedShellMode.noOrganization ||
    AuthenticatedShellMode.organizationsUnavailable => noOrganizationHomeTabs,
    AuthenticatedShellMode.guest => guestHomeTabs,
  };
  if (mode == AuthenticatedShellMode.guest) return tabs;
  return [
    for (final tab in tabs) ...[
      if (tab == HomeTab.account) ...[
        HomeTab.decisions,
        if (artifacts) HomeTab.artifacts,
      ],
      tab,
    ],
  ];
}

List<HomeTab> homeTabsOf(BuildContext context, AuthenticatedShellMode mode) =>
    homeTabsForShellMode(
      mode,
      artifacts: ArtifactsScope.maybeOf(context) != null,
    );

HomeTab landingTabForShellMode(AuthenticatedShellMode mode) =>
    mode == AuthenticatedShellMode.guest ? HomeTab.account : HomeTab.chat;

Widget membersTabForShellMode(
  AuthenticatedShellMode mode, {
  required bool hasTeams,
}) => switch (mode) {
  AuthenticatedShellMode.organization => const MembersScreen(),
  AuthenticatedShellMode.personal =>
    hasTeams ? const MembersScreen() : const NoOrganizationScreen(),
  AuthenticatedShellMode.noOrganization => const NoOrganizationScreen(),
  AuthenticatedShellMode.organizationsUnavailable =>
    const OrganizationsUnavailableScreen(),
  AuthenticatedShellMode.guest => const SizedBox.shrink(),
};
