package com.unstoppabledomains.canopy

import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel

private const val WEB_PAGES_CHANNEL = "com.unstoppabledomains.canopy/web_pages"
private const val CLOSING_LIMIT_MS = 3_000L
private val ENDING_FEATURES = listOf(
    WebViewFeature.MULTI_PROCESS,
    WebViewFeature.GET_WEB_VIEW_RENDERER,
    WebViewFeature.WEB_VIEW_RENDERER_TERMINATE,
)

internal class WebPagesBridge(private val viewById: (Int) -> View?) {
    private val main = Handler(Looper.getMainLooper())
    private val pages = mutableMapOf<Int, WebView>()
    private val closing = mutableMapOf<WebView, MethodChannel.Result>()

    fun register(messenger: BinaryMessenger) {
        MethodChannel(messenger, WEB_PAGES_CHANNEL).setMethodCallHandler { call, result ->
            val id = call.arguments as? Int
            if (id == null) {
                result.error("BAD_ARGS", "${call.method} needs a view id", null)
                return@setMethodCallHandler
            }
            when (call.method) {
                "opened" -> {
                    val page = viewById(id)?.let(::pageIn)
                    if (page == null) {
                        result.error("NO_PAGE", "View $id shows no web page", null)
                        return@setMethodCallHandler
                    }
                    pages[id] = page
                    result.success(null)
                }
                "end" -> result.success(pages[id]?.let(::endProcess) ?: false)
                "closed" -> {
                    val page = pages.remove(id)
                    if (page == null) result.success(null) else close(page, result)
                }
                else -> result.notImplemented()
            }
        }
    }

    fun dispose() {
        main.removeCallbacksAndMessages(null)
        pages.clear()
        closing.clear()
    }

    private fun pageIn(view: View): WebView? = when (view) {
        is WebView -> view
        is ViewGroup -> (0 until view.childCount).firstNotNullOfOrNull { pageIn(view.getChildAt(it)) }
        else -> null
    }

    private fun close(page: WebView, result: MethodChannel.Result) {
        closing[page] = result
        page.webViewClient = closedPage
        main.postDelayed({ if (page in closing && !endProcess(page)) finish(page) }, CLOSING_LIMIT_MS)
    }

    private fun endProcess(page: WebView): Boolean =
        ENDING_FEATURES.all(WebViewFeature::isFeatureSupported) &&
            WebViewCompat.isMultiProcessEnabled() &&
            WebViewCompat.getWebViewRenderProcess(page)?.terminate() == true

    private fun finish(page: WebView) {
        val result = closing.remove(page) ?: return
        page.destroy()
        result.success(null)
    }

    private val closedPage = object : WebViewClient() {
        override fun onPageFinished(view: WebView, url: String?) = finish(view)

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            finish(view)
            return true
        }
    }
}
