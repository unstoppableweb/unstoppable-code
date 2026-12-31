import 'package:flutter/material.dart';
import 'package:mobile/ui/features/auth/view_models/auth_view_model.dart';
import 'package:mobile/ui/features/organizations/view_models/org_view_model.dart';
import 'package:provider/provider.dart';

Future<String?> promptForOrganizationName(
  BuildContext context, {
  required String title,
  required String confirmLabel,
  String initialValue = '',
}) => showDialog<String>(
  context: context,
  builder: (dialogContext) => _OrganizationNameDialog(
    title: title,
    confirmLabel: confirmLabel,
    initialValue: initialValue,
  ),
);

class _OrganizationNameDialog extends StatefulWidget {
  const _OrganizationNameDialog({
    required this.title,
    required this.confirmLabel,
    required this.initialValue,
  });

  final String title;
  final String confirmLabel;
  final String initialValue;

  @override
  State<_OrganizationNameDialog> createState() =>
      _OrganizationNameDialogState();
}

class _OrganizationNameDialogState extends State<_OrganizationNameDialog> {
  late final TextEditingController _controller = TextEditingController(
    text: widget.initialValue,
  );

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: Text(widget.title),
    content: TextField(
      controller: _controller,
      autofocus: true,
      textInputAction: TextInputAction.done,
      onSubmitted: (value) => Navigator.of(context).pop(value),
      decoration: const InputDecoration(
        labelText: 'Name',
        hintText: 'e.g. Acme Engineering',
      ),
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.of(context).pop(),
        child: const Text('Cancel'),
      ),
      FilledButton(
        onPressed: () => Navigator.of(context).pop(_controller.text),
        child: Text(widget.confirmLabel),
      ),
    ],
  );
}

Future<bool> promptCreateOrganization(BuildContext context) async {
  final name = await promptForOrganizationName(
    context,
    title: 'New organization',
    confirmLabel: 'Create',
  );
  if (name == null || name.trim().isEmpty) return false;
  if (!context.mounted) return false;
  final orgVm = context.read<OrgViewModel>();
  final auth = context.read<AuthViewModel>();
  final messenger = ScaffoldMessenger.of(context);
  final newOrgId = await orgVm.create(name.trim());
  if (newOrgId == null) {
    messenger.showSnackBar(
      SnackBar(
        content: Text(
          orgVm.errorMessage ?? 'Could not create the organization.',
        ),
      ),
    );
    return false;
  }
  await auth.reloadOrganizations();
  if (auth.status == AuthStatus.unauthenticated) {
    return true;
  }
  if (auth.organizationsLoadFailed) {
    messenger.showSnackBar(
      const SnackBar(
        content: Text("Organization created, but we couldn't refresh it yet."),
      ),
    );
    return true;
  }
  auth.switchOrg(newOrgId);
  messenger.showSnackBar(const SnackBar(content: Text('Organization created')));
  return true;
}
