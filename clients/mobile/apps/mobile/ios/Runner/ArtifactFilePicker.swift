import WebKit
import flutter_inappwebview_ios

@available(iOS 18.4, *)
private let openPanel = #selector(
  WKUIDelegate.webView(_:runOpenPanelWith:initiatedByFrame:completionHandler:))

extension InAppWebView {
  open override func responds(to selector: Selector!) -> Bool {
    if #available(iOS 18.4, *), selector == openPanel,
      configuration.websiteDataStore.isPersistent
    {
      return false
    }
    return super.responds(to: selector)
  }

  @available(iOS 18.4, *)
  @objc(webView:runOpenPanelWithParameters:initiatedByFrame:completionHandler:)
  public func webView(
    _ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
    initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor ([URL]?) -> Void
  ) {
    completionHandler(nil)
  }
}
