import Flutter
import QuickLook
import UIKit

final class DownloadsChannel: NSObject, QLPreviewControllerDataSource {
  static let shared = DownloadsChannel()

  private var previewing: URL?
  private weak var opened: UIViewController?
  private var opening = false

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
        result(self.open(URL(fileURLWithPath: saved)) != nil)
      case "openFile":
        guard let path = args["path"] as? String else {
          result(FlutterError(code: "BAD_ARGS", message: "openFile needs path", details: nil))
          return
        }
        self.opened = self.open(URL(fileURLWithPath: path)) { [weak self] controller in
          guard let self else { return }
          self.opening = false
          if self.opened !== controller { self.dismiss(controller) }
        }
        self.opening = self.opened != nil
        result(self.opening)
      case "closeFile":
        self.close()
        result(nil)
      default:
        result(FlutterMethodNotImplemented)
      }
    }
  }

  private func save(_ file: URL, name: String) throws -> URL {
    let documents = try FileManager.default.url(
      for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true
    ).appendingPathComponent("Downloads", isDirectory: true)
    try FileManager.default.createDirectory(at: documents, withIntermediateDirectories: true)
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

  private func close() {
    let controller = opened
    opened = nil
    if !opening { dismiss(controller) }
  }

  private func dismiss(_ controller: UIViewController?) {
    controller?.presentingViewController?.dismiss(animated: false)
  }

  private func open(_ url: URL, shown: ((UIViewController) -> Void)? = nil) -> UIViewController? {
    guard let presenter = Self.topViewController() else { return nil }
    if QLPreviewController.canPreview(url as QLPreviewItem) {
      previewing = url
      let preview = QLPreviewController()
      preview.dataSource = self
      presenter.present(preview, animated: true) { shown?(preview) }
      return preview
    } else {
      let share = UIActivityViewController(activityItems: [url], applicationActivities: nil)
      if let popover = share.popoverPresentationController {
        popover.sourceView = presenter.view
        popover.sourceRect = CGRect(
          x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 0, height: 0)
        popover.permittedArrowDirections = []
      }
      presenter.present(share, animated: true) { shown?(share) }
      return share
    }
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
