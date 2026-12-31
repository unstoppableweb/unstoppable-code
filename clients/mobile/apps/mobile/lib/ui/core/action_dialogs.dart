import 'package:flutter/material.dart';
import 'package:mobile/data/services/api_client.dart';

Future<bool> confirmDestructive(
  BuildContext context, {
  required String title,
  required String message,
  required String confirmLabel,
  Key? confirmKey,
}) async {
  final result = await showDialog<bool>(
    context: context,
    builder: (dialogContext) => AlertDialog(
      title: Text(title),
      content: Text(message),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(dialogContext).pop(false),
          child: const Text('Cancel'),
        ),
        FilledButton(
          key: confirmKey,
          style: FilledButton.styleFrom(
            backgroundColor: Theme.of(dialogContext).colorScheme.error,
          ),
          onPressed: () => Navigator.of(dialogContext).pop(true),
          child: Text(confirmLabel),
        ),
      ],
    ),
  );
  return result ?? false;
}

Future<void> guardAction(
  BuildContext context,
  Future<void> Function() action,
  String failureMessage, {
  String? Function(Object error)? failureMessageBuilder,
}) async {
  final messenger = ScaffoldMessenger.of(context);
  try {
    await action();
  } catch (error) {
    messenger.showSnackBar(
      SnackBar(
        content: Text(
          failureMessageBuilder?.call(error) ??
              presentableErrorMessage(error) ??
              failureMessage,
        ),
      ),
    );
  }
}
