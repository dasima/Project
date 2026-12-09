import SwiftUI
import WebKit

@main
struct QixuanApp: App {
    var body: some Scene {
        WindowGroup {
            if let value = Bundle.main.object(forInfoDictionaryKey: "RetailURL") as? String,
               let url = URL(string: value), url.scheme == "https", url.host != "shop.example.com" {
                StoreView(url: url)
            } else {
                Text("请设置商城 HTTPS 地址")
            }
        }
    }
}

struct StoreView: UIViewRepresentable {
    let url: URL

    func makeCoordinator() -> NavigationDelegate { NavigationDelegate(origin: url) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        view.allowsBackForwardNavigationGestures = true
        view.load(URLRequest(url: url))
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}

    final class NavigationDelegate: NSObject, WKNavigationDelegate {
        let origin: URL

        init(origin: URL) { self.origin = origin }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let next = action.request.url,
                  next.scheme == origin.scheme, next.host == origin.host, next.port == origin.port else {
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }
    }
}
