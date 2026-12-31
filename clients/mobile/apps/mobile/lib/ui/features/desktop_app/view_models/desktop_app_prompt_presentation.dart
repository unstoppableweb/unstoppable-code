import 'package:flutter/widgets.dart';

enum DesktopAppPromptAction { share, copy, notNow, dismissed }

typedef DesktopAppPromptChoice = ({
  DesktopAppPromptAction action,
  Rect? shareOrigin,
});

typedef DesktopAppPromptPresenter =
    Future<DesktopAppPromptChoice> Function(BuildContext context);
