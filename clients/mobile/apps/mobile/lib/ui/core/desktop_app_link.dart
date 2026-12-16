import 'package:flutter/widgets.dart';

/// Sends the desktop app's download link from the phone: the share sheet or
/// the clipboard. The desktop app prompt implements it; setup offers it when
/// no computer was found, without depending on that feature.
abstract interface class DesktopAppLink {
  /// Opens the share sheet, anchored to [origin] on iPad.
  Future<void> shareLink({Rect? origin});

  /// Copies the link and says whether it worked.
  Future<void> copyLink(BuildContext context);
}
