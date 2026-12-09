package cn.qixuan.store;

import android.app.Activity;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Bundle;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import java.util.Objects;

public final class StoreActivity extends Activity {
    private WebView store;

    @Override
    protected void onCreate(Bundle previousState) {
        super.onCreate(previousState);
        Uri origin = Uri.parse(BuildConfig.RETAIL_URL);
        store = new WebView(this);
        store.getSettings().setJavaScriptEnabled(true);
        store.getSettings().setDomStorageEnabled(true);
        store.getSettings().setAllowFileAccess(false);
        store.getSettings().setAllowContentAccess(false);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(store, false);
        store.setWebChromeClient(new WebChromeClient());
        store.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri next = request.getUrl();
                return request.isForMainFrame() && (!Objects.equals(origin.getHost(), next.getHost())
                    || !Objects.equals(origin.getScheme(), next.getScheme()) || origin.getPort() != next.getPort());
            }
        });
        if (android.os.Build.VERSION.SDK_INT >= 30) {
            store.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets bars = insets.getInsets(WindowInsets.Type.systemBars());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return insets;
            });
        }
        setContentView(store);
        if (previousState == null || store.restoreState(previousState) == null) store.loadUrl(origin.toString());
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        store.saveState(outState);
    }

    @Override
    public void onBackPressed() {
        if (store.canGoBack()) store.goBack();
        else super.onBackPressed();
    }
}
