import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/app-bar/canopy_app_bar.dart';
import 'package:mobile/core/design-system/app-bar/canopy_scaffold.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/ui/core/widgets/state_message_view.dart';
import 'package:mobile/ui/features/auth/view_models/auth_view_model.dart';
import 'package:mobile/ui/core/navigation/home_navigation_scope.dart';
import 'package:mobile/ui/features/home/views/widgets/workspace_context_switcher.dart';
import 'package:provider/provider.dart';

class OrganizationContextGate extends StatelessWidget {
  const OrganizationContextGate({
    required this.title,
    required this.child,
    super.key,
  });

  final String title;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final auth = context.watch<AuthViewModel>();
    if (auth.activeOrgId != null || auth.organizations.isEmpty) return child;
    return CanopyScaffold(
      appBar: CanopyAppBar(
        leading: Align(
          alignment: Alignment.centerLeft,
          child: HomeMenuButton.maybeOf(context, designSystem: true),
        ),
        content: Text(title),
      ),
      body: StateMessageView(
        key: const ValueKey('organization-context-gate'),
        glyph: CanopyGlyph.buildings,
        title: 'Choose an organization',
        message:
            '$title belongs to an organization. You are working in Personal.',
        actionLabel: 'Choose organization',
        onAction: () => unawaited(showOrganizationPicker(context)),
      ),
    );
  }
}
