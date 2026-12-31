import 'package:flutter/widgets.dart';

abstract interface class DesktopAppLink {
  Future<void> shareLink({Rect? origin});

  Future<void> copyLink(BuildContext context);
}
