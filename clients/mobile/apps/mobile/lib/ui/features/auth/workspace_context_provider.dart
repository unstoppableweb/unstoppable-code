import 'package:mobile/data/models/workspace_context.dart';
import 'package:mobile/ui/core/workspace_context_label.dart';
import 'package:mobile/ui/features/auth/view_models/auth_view_model.dart';
import 'package:provider/provider.dart';
import 'package:provider/single_child_widget.dart';

SingleChildWidget workspaceContextProvider() => MultiProvider(
  providers: [
    ProxyProvider<AuthViewModel, WorkspaceContext>(
      update: (_, auth, _) => auth.workspaceContext,
    ),
    ProxyProvider<AuthViewModel, WorkspaceContextLabel>(
      update: (_, auth, _) => WorkspaceContextLabel(
        auth.workspaceContext.isPersonal
            ? 'Personal'
            : auth.activeOrganization?.name ?? 'this organization',
      ),
    ),
  ],
);
