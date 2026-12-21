import Flutter
import QuickLook
import UIKit

/// `com.unstoppabledomains.canopy/downloads`: keeps a file the phone
/// downloaded from a computer, and opens it.
///
/// iOS has no shared Downloads folder, so files go to a Downloads folder in
/// the app's Documents, which the Files app shows under On My iPhone
/// (`UIFileSharingEnabled` and `LSSupportsOpeningDocumentsInPlace` in
/// Info.plist). Those keys show all of Documents to the person, so nothing
/// else may be stored there; app data belongs in Application Support. Opening shows a
/// Quick Look preview, whose share button offers Open in; a file Quick Look
/// can't show opens the share sheet directly.
final class DownloadsChannel: NSObject, QLPreviewControllerDataSource {
  static let shared = DownloadsChannel()

  private var previewing: URL?

  func register(messenger: FlutterBinaryMessenger) {
    FlutterMethodChannel(
      name: "com.unstoppabledomains.canopy/downloads", binaryMessenger: messenger
    ).setMethodCallHandler { [weak self] call, result in
      guard let self, let args = call.arguments as? [String: Any] else {
        result(FlutterMethodNotImplemented)
        return
      }
      switch call.method {
      case "save":
        guard let path = args["path"] as? String, let name = args["name"] as? String else {
          result(FlutterError(code: "BAD_ARGS", message: "save needs path and name", details: nil))
          return
        }
        do {
          result(try self.save(URL(fileURLWithPath: path), name: name).path)
        } catch {
          result(
            FlutterError(code: "SAVE_FAILED", message: error.localizedDescription, details: nil))
        }
      case "open":
        guard let saved = args["saved"] as? String else {
          result(FlutterError(code: "BAD_ARGS", message: "open needs saved", details: nil))
          return
        }
        result(self.open(URL(fileURLWithPath: saved)))
      default:
        result(FlutterMethodNotImplemented)
      }
    }
  }

  /// Moves the download into Documents/Downloads as `name`, or
  /// `name (1).ext` and so on when it is taken.
  private func save(_ file: URL, name: String) throws -> URL {
    let documents = try FileManager.default.url(
      for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true
    ).appendingPathComponent("Downloads", isDirectory: true)
    try FileManager.default.createDirectory(at: documents, withIntermediateDirectories: true)
    // Only the last path component, so a name can't leave Documents.
    let safeName = (name as NSString).lastPathComponent
    let base = (safeName.isEmpty ? "Download" : safeName) as NSString
    let stem = base.deletingPathExtension
    let ext = base.pathExtension
    var target = documents.appendingPathComponent(base as String)
    var n = 1
    while FileManager.default.fileExists(atPath: target.path) {
      let candidate = ext.isEmpty ? "\(stem) (\(n))" : "\(stem) (\(n)).\(ext)"
      target = documents.appendingPathComponent(candidate)
      n += 1
    }
    try FileManager.default.moveItem(at: file, to: target)
    return target
  }

  private func open(_ url: URL) -> Bool {
    guard let presenter = Self.topViewController() else { return false }
    if QLPreviewController.canPreview(url as QLPreviewItem) {
      previewing = url
      let preview = QLPreviewController()
      preview.dataSource = self
      presenter.present(preview, animated: true)
    } else {
      let share = UIActivityViewController(activityItems: [url], applicationActivities: nil)
      // iPad shows the share sheet as a popover, which needs an anchor.
      if let popover = share.popoverPresentationController {
        popover.sourceView = presenter.view
        popover.sourceRect = CGRect(
          x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 0, height: 0)
        popover.permittedArrowDirections = []
      }
      presenter.present(share, animated: true)
    }
    return true
  }

  private static func topViewController() -> UIViewController? {
    let window = UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap(\.windows)
      .first(where: \.isKeyWindow)
    var top = window?.rootViewController
    while let presented = top?.presentedViewController {
      top = presented
    }
    return top
  }

  func numberOfPreviewItems(in controller: QLPreviewController) -> Int {
    previewing == nil ? 0 : 1
  }

  func previewController(_ controller: QLPreviewController, previewItemAt index: Int)
    -> QLPreviewItem
  {
    (previewing ?? URL(fileURLWithPath: "/")) as QLPreviewItem
  }
}
