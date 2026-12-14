package com.ailive.client;

import android.app.Activity;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.Objects;

public class MainActivity extends Activity {
    private WebView browser;
    private LinearLayout root;
    private LinearLayout errorPanel;
    private Uri server;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        server = Uri.parse(BuildConfig.SERVER_URL);
        root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setFitsSystemWindows(true);
        root.setBackgroundColor(Color.WHITE);
        setContentView(root);

        if (!validServer(server)) {
            showError("请使用有效的 HTTPS 服务地址构建应用。", false);
            return;
        }
        browser = new WebView(this);
        WebSettings settings = browser.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setMediaPlaybackRequiresUserGesture(false);
        CookieManager.getInstance().setAcceptThirdPartyCookies(browser, false);
        browser.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri target = request.getUrl();
                return !Objects.equals(server.getScheme(), target.getScheme()) ||
                    !Objects.equals(server.getHost(), target.getHost()) || server.getPort() != target.getPort();
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) showError("无法连接到直播服务。", true);
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                if (request.isForMainFrame()) showError("直播服务暂时不可用。", true);
            }
        });
        root.addView(browser, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        browser.loadUrl(server.toString());
    }

    private boolean validServer(Uri address) {
        String host = address.getHost();
        if (host == null || address.getUserInfo() != null || !"/app".equals(address.getPath())) return false;
        if ("https".equals(address.getScheme())) return true;
        return BuildConfig.DEBUG && "http".equals(address.getScheme()) &&
            ("10.0.2.2".equals(host) || "localhost".equals(host) || "127.0.0.1".equals(host));
    }

    private void showError(String message, boolean allowRetry) {
        if (errorPanel != null) return;
        errorPanel = new LinearLayout(this);
        errorPanel.setOrientation(LinearLayout.VERTICAL);
        int padding = (int) (24 * getResources().getDisplayMetrics().density);
        errorPanel.setPadding(padding, padding, padding, padding);
        TextView text = new TextView(this);
        text.setText(message);
        errorPanel.addView(text);
        if (allowRetry) {
            Button retry = new Button(this);
            retry.setText("重试");
            retry.setOnClickListener(view -> {
                root.removeView(errorPanel);
                errorPanel = null;
                browser.loadUrl(server.toString());
            });
            errorPanel.addView(retry);
        }
        root.addView(errorPanel, 0);
    }

    @Override
    protected void onDestroy() {
        if (browser != null) {
            root.removeView(browser);
            browser.destroy();
        }
        super.onDestroy();
    }
}
