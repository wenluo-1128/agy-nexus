package io.agynexus.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Insets;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.SystemClock;
import android.text.InputType;
import android.util.Base64;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.Toast;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.UnsupportedEncodingException;
import java.net.URLDecoder;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public class MainActivity extends Activity {

    private static final String ALLOWED_SCHEME = ServerConfigStore.ALLOWED_SCHEME;
    private static final String APP_VERSION = "1.4.2";
    private static final String OFFLINE_SETTINGS_ACTION = "agy-settings://server";

    private static final int COLOR_LIGHT_BG = 0xFFF7F5F0;
    private static final int COLOR_DARK_BG = 0xFF141413;

    private static final int REQUEST_CODE_FILE_CHOOSER = 1001;
    private static final int REQUEST_CODE_AUDIO_PERMISSION = 1002;
    private static final int REQUEST_CODE_STORAGE_PERMISSION = 1003;
    private static final int REQUEST_CODE_VOICE_PERMISSION = 1005;
    private static final int REQUEST_CODE_NOTIF_PERMISSION = 1006;

    private static final int VOICE_SAMPLE_RATE = 16000;
    private static final long VOICE_MAX_DURATION_MS = 90_000L;
    private static final long VOICE_RMS_INTERVAL_MS = 40L;

    private static final long DOUBLE_BACK_EXIT_MS = 2000L;
    private static final String STATE_DARK_THEME = "agy_dark_theme";

    private static final Pattern FILENAME_STAR_PATTERN = Pattern.compile(
            "filename\\*\\s*=\\s*(?:UTF-8|utf-8)''([^;\\r\\n]+)"
    );

    private FrameLayout rootContainer;
    private WebView webView;

    private ValueCallback<Uri[]> filePathCallback;
    private PermissionRequest pendingPermissionRequest;
    private PendingDownload pendingDownload;
    private OnBackInvokedCallback backInvokedCallback;
    private final Object voiceRecordLock = new Object();
    private AudioRecord voiceAudioRecord;
    private Thread voiceRecordThread;
    private volatile boolean voiceRecordingActive = false;
    private volatile boolean voiceRecordingCancelled = false;
    private final AtomicReference<String> pendingVoiceAudioBase64 = new AtomicReference<>("");
    private boolean pendingVoiceAfterPerm = false;
    private long voiceRecordStartedMs = 0L;
    private long lastRmsSentMs = 0L;

    private boolean isDarkTheme = false;
    private boolean clearHistoryAfterRecovery = false;
    private long lastBackPressElapsedMs = 0L;

    private volatile boolean showingOfflinePage = false;
    private volatile boolean trustedOriginActive = false;
    private volatile boolean hasLoadedTrustedPage = false;
    private volatile boolean mainFrameErrorOccurred = false;
    private volatile boolean authActive = false;
    private volatile boolean monitorServiceStarted = false;
    private volatile String currentPageUrl = "";
    private volatile boolean isImmersiveFullscreen = false;
    private final AtomicReference<String> pendingOpenConversationId = new AtomicReference<>("");
    private volatile ServerConfigStore.ServerTarget activeServer;

    private static final class PendingDownload {
        final String url;
        final String userAgent;
        final String contentDisposition;
        final String mimeType;

        PendingDownload(String url, String userAgent, String contentDisposition, String mimeType) {
            this.url = url;
            this.userAgent = userAgent;
            this.contentDisposition = contentDisposition;
            this.mimeType = mimeType;
        }
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        activeServer = ServerConfigStore.getActive(this);

        if (savedInstanceState != null) {
            isDarkTheme = savedInstanceState.getBoolean(STATE_DARK_THEME, false);
        }

        AgyNotificationHelper.ensureChannels(this);
        SharedPreferences monitorPrefs = getSharedPreferences(AgyMonitorService.PREFS_NAME, MODE_PRIVATE);
        authActive = monitorPrefs.getBoolean(AgyMonitorService.KEY_AUTH_ACTIVE, false);
        extractConversationIdFromIntent(getIntent());

        rootContainer = new FrameLayout(this);
        rootContainer.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));
        rootContainer.setBackgroundColor(isDarkTheme ? COLOR_DARK_BG : COLOR_LIGHT_BG);

        webView = createHardenedWebView();
        rootContainer.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        setContentView(rootContainer);
        configureWindowInsets();
        applySystemBarTheme(isDarkTheme);
        rootContainer.post(() -> applySystemBarTheme(isDarkTheme));

        registerNativeBackHandler();

        boolean restored = false;
        if (savedInstanceState != null) {
            restored = webView.restoreState(savedInstanceState) != null;
        }
        if (restored) {
            String restoredUrl = webView.getUrl();
            if (isAllowedUrl(restoredUrl)) {
                showingOfflinePage = false;
                mainFrameErrorOccurred = false;
                currentPageUrl = restoredUrl;
                trustedOriginActive = true;
                hasLoadedTrustedPage = true;
            } else {
                loadAppUrl();
            }
        } else {
            loadAppUrl();
        }

        maybeRequestNotificationPermission(false);
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @SuppressWarnings("deprecation")
    private WebView createHardenedWebView() {
        WebView.setWebContentsDebuggingEnabled(false);

        WebView view = new WebView(this);
        view.setBackgroundColor(isDarkTheme ? COLOR_DARK_BG : COLOR_LIGHT_BG);
        view.setOverScrollMode(View.OVER_SCROLL_NEVER);
        view.setHapticFeedbackEnabled(true);
        view.setFocusable(true);
        view.setFocusableInTouchMode(true);

        WebSettings settings = view.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);

        // Strict file/content/mixed-content hardening
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSafeBrowsingEnabled(true);
        settings.setGeolocationEnabled(false);
        settings.setSaveFormData(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);

        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);

        String defaultUa = settings.getUserAgentString();
        if (defaultUa != null && !defaultUa.contains("AGYAndroid/")) {
            settings.setUserAgentString(defaultUa + " AGYAndroid/" + APP_VERSION);
        }

        // Strict first-party cookies only
        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        cookieManager.setAcceptThirdPartyCookies(view, false);

        view.addJavascriptInterface(new AgyNativeBridge(), "AgyNative");
        view.setWebViewClient(new AgyWebViewClient());
        view.setWebChromeClient(new AgyWebChromeClient());
        view.setDownloadListener(this::handleDownloadRequest);

        return view;
    }

    private void configureWindowInsets() {
        Window window = getWindow();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.setNavigationBarContrastEnforced(false);
            window.setStatusBarContrastEnforced(false);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setDecorFitsSystemWindows(false);
            rootContainer.setOnApplyWindowInsetsListener((view, windowInsets) -> {
                Insets systemBars = windowInsets.getInsets(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout()
                );
                Insets ime = windowInsets.getInsets(WindowInsets.Type.ime());
                if (isImmersiveFullscreen) {
                    view.setPadding(0, 0, 0, ime.bottom);
                } else {
                    int bottomPadding = Math.max(systemBars.bottom, ime.bottom);
                    view.setPadding(systemBars.left, systemBars.top, systemBars.right, bottomPadding);
                }
                return WindowInsets.CONSUMED;
            });
            rootContainer.requestApplyInsets();
        }
    }

    @SuppressWarnings("deprecation")
    private void applySystemBarTheme(boolean dark) {
        this.isDarkTheme = dark;
        int barColor = dark ? COLOR_DARK_BG : COLOR_LIGHT_BG;

        if (rootContainer != null) {
            rootContainer.setBackgroundColor(barColor);
        }
        if (webView != null) {
            webView.setBackgroundColor(barColor);
        }

        Window window = getWindow();
        if (window == null) {
            return;
        }

        if (Build.VERSION.SDK_INT < 35) {
            window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
            window.setStatusBarColor(barColor);
            window.setNavigationBarColor(barColor);
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsetsController controller = window.getInsetsController();
            if (controller != null) {
                int lightBarsMask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                controller.setSystemBarsAppearance(dark ? 0 : lightBarsMask, lightBarsMask);
            }
        } else {
            View decorView = window.getDecorView();
            if (decorView != null) {
                int flags = decorView.getSystemUiVisibility();
                int lightMask = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                    lightMask |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                }
                if (dark) {
                    flags &= ~lightMask;
                } else {
                    flags |= lightMask;
                }
                decorView.setSystemUiVisibility(flags);
            }
        }
    }

    private void registerNativeBackHandler() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            backInvokedCallback = this::handleBackAction;
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                    backInvokedCallback
            );
        }
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        handleBackAction();
    }

    private void handleBackAction() {
        if (isFinishing() || isDestroyed()) {
            return;
        }
        if (webView == null || showingOfflinePage || !isTrustedLiveWebView()) {
            handleDoubleBackExit();
            return;
        }
        webView.evaluateJavascript(
                "(function(){try{return Boolean(window.__agyHandleBack && window.__agyHandleBack());}catch(e){return false;}})()",
                result -> {
                    if (isFinishing() || isDestroyed()) {
                        return;
                    }
                    if ("true".equals(result)) {
                        return;
                    }
                    if (webView != null && webView.canGoBack()) {
                        webView.goBack();
                    } else {
                        handleDoubleBackExit();
                    }
                }
        );
    }

    private void handleDoubleBackExit() {
        long now = SystemClock.elapsedRealtime();
        if (now - lastBackPressElapsedMs <= DOUBLE_BACK_EXIT_MS) {
            finish();
        } else {
            lastBackPressElapsedMs = now;
            Toast.makeText(this, "再按一次退出 AGY", Toast.LENGTH_SHORT).show();
        }
    }

    private void loadAppUrl() {
        ServerConfigStore.ServerTarget target = activeServer != null ? activeServer : ServerConfigStore.getActive(this);
        activeServer = target;
        showingOfflinePage = false;
        mainFrameErrorOccurred = false;
        currentPageUrl = target.url;
        trustedOriginActive = true;
        if (webView != null) {
            webView.loadUrl(target.url);
        }
    }

    private void showOfflinePage(String subtitle) {
        if (isImmersiveFullscreen) {
            applyImmersiveFullscreen(false, false);
        }
        ServerConfigStore.ServerTarget target = activeServer != null ? activeServer : ServerConfigStore.getActive(this);
        showingOfflinePage = true;
        trustedOriginActive = false;
        hasLoadedTrustedPage = false;
        currentPageUrl = "";
        clearHistoryAfterRecovery = true;
        if (webView != null) {
            webView.loadDataWithBaseURL(
                    "about:blank",
                    buildOfflineHtml(isDarkTheme, subtitle, target.url),
                    "text/html",
                    "UTF-8",
                    null
            );
        }
    }

    private void stopMonitorServiceForSwitch() {
        authActive = false;
        monitorServiceStarted = false;
        try {
            stopService(new Intent(this, AgyMonitorService.class));
        } catch (RuntimeException ignored) {
            // ignore
        }
    }

    private boolean updateServerUrlAndReload(String rawUrl) {
        ServerConfigStore.ServerTarget saved = ServerConfigStore.save(this, rawUrl);
        if (saved == null) {
            return false;
        }
        activeServer = saved;
        stopMonitorServiceForSwitch();
        clearHistoryAfterRecovery = true;
        loadAppUrl();
        return true;
    }

    private void resetServerUrlAndReload() {
        activeServer = ServerConfigStore.reset(this);
        stopMonitorServiceForSwitch();
        clearHistoryAfterRecovery = true;
        loadAppUrl();
    }

    private void showServerUrlDialog() {
        if (isFinishing() || isDestroyed()) {
            return;
        }
        ServerConfigStore.ServerTarget target = activeServer != null ? activeServer : ServerConfigStore.getActive(this);
        float density = getResources().getDisplayMetrics().density;
        int padH = Math.round(20 * density);
        int padTop = Math.round(12 * density);

        LinearLayout container = new LinearLayout(this);
        container.setOrientation(LinearLayout.VERTICAL);
        container.setPadding(padH, padTop, padH, 0);

        final EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setSingleLine(true);
        input.setHint("https://agy.yourdomain.com");
        input.setText(target.url);
        input.setSelection(input.getText().length());
        container.addView(input);

        new AlertDialog.Builder(this)
                .setTitle("设置服务器域名")
                .setMessage("请输入你的 AGY Nexus 私有服务器 HTTPS 域名：")
                .setView(container)
                .setPositiveButton("保存并连接", (dialog, which) -> {
                    String entered = input.getText() != null ? input.getText().toString() : "";
                    if (!updateServerUrlAndReload(entered)) {
                        Toast.makeText(
                                MainActivity.this,
                                "请输入有效的 HTTPS 域名（如 agy.yourdomain.com）",
                                Toast.LENGTH_LONG
                        ).show();
                    }
                })
                .setNeutralButton("恢复默认", (dialog, which) -> resetServerUrlAndReload())
                .setNegativeButton("取消", null)
                .show();
    }

    private boolean isAllowedOrigin(Uri uri) {
        return ServerConfigStore.isAllowedOrigin(activeServer, uri);
    }

    private boolean isAllowedUrl(String url) {
        return ServerConfigStore.isAllowedUrl(activeServer, url);
    }

    private boolean isTrustedSnapshot() {
        return !showingOfflinePage && trustedOriginActive && isAllowedUrl(currentPageUrl);
    }

    private boolean isTrustedLiveWebView() {
        return !isFinishing()
                && !isDestroyed()
                && webView != null
                && !showingOfflinePage
                && isAllowedUrl(webView.getUrl());
    }

    private void openExternalBrowser(Uri uri) {
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
        } catch (ActivityNotFoundException ignored) {
            Toast.makeText(this, "未找到可用的外部浏览器", Toast.LENGTH_SHORT).show();
        }
    }

    private void handleDownloadRequest(
            String url,
            String userAgent,
            String contentDisposition,
            String mimeType,
            long contentLength
    ) {
        if (url == null || url.isEmpty()) {
            return;
        }
        Uri uri = Uri.parse(url);
        if (!ALLOWED_SCHEME.equalsIgnoreCase(uri.getScheme())) {
            Toast.makeText(this, "已拦截不安全的非 HTTPS 下载链接", Toast.LENGTH_SHORT).show();
            return;
        }

        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            if (checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE)
                    != PackageManager.PERMISSION_GRANTED) {
                pendingDownload = new PendingDownload(url, userAgent, contentDisposition, mimeType);
                requestPermissions(
                        new String[]{Manifest.permission.WRITE_EXTERNAL_STORAGE},
                        REQUEST_CODE_STORAGE_PERMISSION
                );
                return;
            }
        }

        enqueueSystemDownload(uri, url, userAgent, contentDisposition, mimeType);
    }

    private void enqueueSystemDownload(
            Uri uri,
            String url,
            String userAgent,
            String contentDisposition,
            String mimeType
    ) {
        try {
            String fileName = resolveDownloadFileName(url, contentDisposition, mimeType);
            DownloadManager.Request request = new DownloadManager.Request(uri);
            if (mimeType != null && !mimeType.isEmpty()) {
                request.setMimeType(mimeType);
            }
            if (userAgent != null && !userAgent.isEmpty()) {
                request.addRequestHeader("User-Agent", userAgent);
            }
            // Only forward session cookies to the trusted first-party origin
            if (isAllowedOrigin(uri)) {
                String cookies = CookieManager.getInstance().getCookie(url);
                if (cookies != null && !cookies.isEmpty()) {
                    request.addRequestHeader("Cookie", cookies);
                }
            }
            request.setTitle(fileName);
            request.setDescription("正在通过 AGY 下载");
            request.setNotificationVisibility(
                    DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED
            );
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);

            DownloadManager dm = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
            if (dm != null) {
                dm.enqueue(request);
                Toast.makeText(this, "开始下载文件…", Toast.LENGTH_SHORT).show();
            }
        } catch (IllegalArgumentException | SecurityException e) {
            Toast.makeText(this, "无法启动文件下载", Toast.LENGTH_SHORT).show();
        }
    }

    private static String resolveDownloadFileName(
            String url,
            String contentDisposition,
            String mimeType
    ) {
        String candidate = null;
        if (contentDisposition != null && !contentDisposition.isEmpty()) {
            Matcher matcher = FILENAME_STAR_PATTERN.matcher(contentDisposition);
            if (matcher.find()) {
                String encoded = matcher.group(1);
                if (encoded != null) {
                    try {
                        candidate = URLDecoder.decode(encoded.trim(), "UTF-8");
                    } catch (UnsupportedEncodingException | IllegalArgumentException ignored) {
                        candidate = null;
                    }
                }
            }
        }
        if (candidate == null || candidate.isEmpty()) {
            candidate = URLUtil.guessFileName(url, contentDisposition, mimeType);
        }
        if (candidate == null || candidate.isEmpty()) {
            return "agy-download";
        }
        String sanitized = candidate
                .replace('\\', '_')
                .replace('/', '_')
                .replace("..", "_")
                .trim();
        return sanitized.isEmpty() ? "agy-download" : sanitized;
    }

    @Override
    @SuppressWarnings("deprecation")
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQUEST_CODE_FILE_CHOOSER) {
            return;
        }
        if (filePathCallback == null) {
            return;
        }

        Uri[] results = null;
        if (resultCode == RESULT_OK && data != null) {
            ClipData clipData = data.getClipData();
            if (clipData != null && clipData.getItemCount() > 0) {
                int count = clipData.getItemCount();
                List<Uri> uris = new ArrayList<>(count);
                for (int i = 0; i < count; i++) {
                    Uri itemUri = clipData.getItemAt(i).getUri();
                    if (itemUri != null) {
                        uris.add(itemUri);
                    }
                }
                if (!uris.isEmpty()) {
                    results = uris.toArray(new Uri[0]);
                }
            } else if (data.getData() != null) {
                results = new Uri[]{data.getData()};
            } else {
                results = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
            }
        }

        filePathCallback.onReceiveValue(results);
        filePathCallback = null;
    }

    @Override
    public void onRequestPermissionsResult(
            int requestCode,
            String[] permissions,
            int[] grantResults
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        boolean granted = grantResults.length > 0
                && grantResults[0] == PackageManager.PERMISSION_GRANTED;

        if (requestCode == REQUEST_CODE_AUDIO_PERMISSION) {
            PermissionRequest request = pendingPermissionRequest;
            pendingPermissionRequest = null;
            if (request != null) {
                if (granted && isAllowedOrigin(request.getOrigin())) {
                    request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                } else {
                    request.deny();
                }
            }
        } else if (requestCode == REQUEST_CODE_VOICE_PERMISSION) {
            boolean shouldLaunch = pendingVoiceAfterPerm;
            pendingVoiceAfterPerm = false;
            if (granted && shouldLaunch) {
                startNativeAudioRecording();
            } else {
                deliverVoiceError("需要麦克风权限才能使用语音输入");
            }
        } else if (requestCode == REQUEST_CODE_STORAGE_PERMISSION) {
            PendingDownload task = pendingDownload;
            pendingDownload = null;
            if (task != null) {
                if (granted) {
                    Uri uri = Uri.parse(task.url);
                    enqueueSystemDownload(
                            uri,
                            task.url,
                            task.userAgent,
                            task.contentDisposition,
                            task.mimeType
                    );
                } else {
                    Toast.makeText(this, "需要存储权限才能保存下载文件", Toast.LENGTH_SHORT).show();
                }
            }
        } else if (requestCode == REQUEST_CODE_NOTIF_PERMISSION) {
            // Permission result recorded by OS; refusal does not block normal app usage
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        extractConversationIdFromIntent(intent);
        dispatchPendingConversationIfReady();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (monitorServiceStarted) {
            monitorServiceStarted = false;
            stopMonitorServiceGracefully();
        }
        if (webView != null) {
            webView.onResume();
            webView.resumeTimers();
        }
        if (isTrustedLiveWebView()) {
            notifyJsAppResume();
            dispatchPendingConversationIfReady();
        }
    }

    @Override
    protected void onPause() {
        CookieManager.getInstance().flush();
        notifyJsAppPause();
        SharedPreferences monitorPrefs = getSharedPreferences(AgyMonitorService.PREFS_NAME, MODE_PRIVATE);
        boolean shouldMonitor = authActive || monitorPrefs.getBoolean(AgyMonitorService.KEY_AUTH_ACTIVE, false);
        if (shouldMonitor) {
            try {
                Intent serviceIntent = new Intent(this, AgyMonitorService.class);
                serviceIntent.setAction(AgyMonitorService.ACTION_START_OR_UPDATE);
                startForegroundService(serviceIntent);
                monitorServiceStarted = true;
            } catch (IllegalStateException | SecurityException ignored) {
                monitorServiceStarted = false;
            }
        }
        if (webView != null) {
            webView.onPause();
        }
        super.onPause();
    }

    @Override
    protected void onStop() {
        CookieManager.getInstance().flush();
        super.onStop();
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        outState.putBoolean(STATE_DARK_THEME, isDarkTheme);
        if (webView != null && !showingOfflinePage) {
            webView.saveState(outState);
        }
    }

    @Override
    protected void onDestroy() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && backInvokedCallback != null) {
            getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backInvokedCallback);
            backInvokedCallback = null;
        }
        if (filePathCallback != null) {
            filePathCallback.onReceiveValue(null);
            filePathCallback = null;
        }
        if (pendingPermissionRequest != null) {
            pendingPermissionRequest.deny();
            pendingPermissionRequest = null;
        }
        pendingDownload = null;
        pendingVoiceAfterPerm = false;
        stopAndDiscardVoiceRecorder();

        if (webView != null) {
            if (rootContainer != null) {
                rootContainer.removeView(webView);
            }
            webView.stopLoading();
            webView.removeJavascriptInterface("AgyNative");
            webView.setWebViewClient(null);
            webView.setWebChromeClient(null);
            webView.setDownloadListener(null);
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    private final class AgyNativeBridge {

        @JavascriptInterface
        public void setTheme(String theme) {
            if (!isTrustedSnapshot() || theme == null) {
                return;
            }
            final String normalized = theme.trim().toLowerCase(Locale.ROOT);
            if (!"dark".equals(normalized) && !"light".equals(normalized)) {
                return;
            }
            final boolean dark = "dark".equals(normalized);
            runOnUiThread(() -> {
                if (!isTrustedLiveWebView()) {
                    return;
                }
                applySystemBarTheme(dark);
            });
        }

        @JavascriptInterface
        public void haptic() {
            if (!isTrustedSnapshot()) {
                return;
            }
            runOnUiThread(() -> {
                if (!isTrustedLiveWebView()) {
                    return;
                }
                webView.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK);
            });
        }

        @JavascriptInterface
        public String getAppVersion() {
            if (!isTrustedSnapshot()) {
                return "";
            }
            return APP_VERSION;
        }

        @JavascriptInterface
        public String getServerUrl() {
            if (!isTrustedSnapshot()) {
                return "";
            }
            ServerConfigStore.ServerTarget target = activeServer;
            return target != null ? target.url : ServerConfigStore.getDefaultUrl();
        }

        @JavascriptInterface
        public String getDefaultServerUrl() {
            if (!isTrustedSnapshot()) {
                return "";
            }
            return ServerConfigStore.getDefaultUrl();
        }

        @JavascriptInterface
        public boolean setServerUrl(String rawUrl) {
            if (!isTrustedSnapshot()) {
                return false;
            }
            if (ServerConfigStore.normalize(rawUrl) == null) {
                return false;
            }
            runOnUiThread(() -> {
                if (!isTrustedLiveWebView()) {
                    return;
                }
                updateServerUrlAndReload(rawUrl);
            });
            return true;
        }

        @JavascriptInterface
        public void resetServerUrl() {
            if (!isTrustedSnapshot()) {
                return;
            }
            runOnUiThread(() -> {
                if (!isTrustedLiveWebView()) {
                    return;
                }
                resetServerUrlAndReload();
            });
        }

        @JavascriptInterface
        public void setFullscreen(boolean enabled, boolean landscape) {
            if (!isTrustedSnapshot()) {
                return;
            }
            runOnUiThread(() -> {
                if (!isTrustedLiveWebView()) {
                    return;
                }
                applyImmersiveFullscreen(enabled, landscape);
            });
        }

        @JavascriptInterface
        public boolean hasVoiceInput() {
            return isTrustedSnapshot();
        }

        @JavascriptInterface
        public boolean hasInlineVoice() {
            return isTrustedSnapshot();
        }

        @JavascriptInterface
        public void startVoiceInput() {
            if (!isTrustedSnapshot()) {
                return;
            }
            runOnUiThread(() -> {
                if (!isTrustedLiveWebView()) {
                    return;
                }
                startNativeAudioRecording();
            });
        }

        @JavascriptInterface
        public void stopVoiceInput() {
            if (!isTrustedSnapshot()) {
                return;
            }
            runOnUiThread(() -> {
                if (!isTrustedLiveWebView()) {
                    return;
                }
                if (voiceRecordingActive) {
                    deliverVoiceState("recognizing");
                    voiceRecordingCancelled = false;
                    voiceRecordingActive = false;
                } else {
                    deliverVoiceState("idle");
                }
            });
        }

        @JavascriptInterface
        public void cancelVoiceInput() {
            if (!isTrustedSnapshot()) {
                return;
            }
            runOnUiThread(() -> {
                stopAndDiscardVoiceRecorder();
                if (isTrustedLiveWebView()) {
                    deliverVoiceState("idle");
                }
            });
        }

        @JavascriptInterface
        public String consumeLastVoiceAudioBase64() {
            if (!isTrustedSnapshot()) {
                return "";
            }
            String audio = pendingVoiceAudioBase64.getAndSet("");
            return audio == null ? "" : audio;
        }

        @JavascriptInterface
        public void notifyTaskCompleted(
                String eventId,
                String conversationId,
                String title,
                String summary
        ) {
            if (!isTrustedSnapshot()) {
                return;
            }
            AgyNotificationHelper.showTaskCompletedNotification(
                    MainActivity.this,
                    eventId,
                    conversationId,
                    title,
                    summary
            );
        }

        @JavascriptInterface
        public void setAuthState(boolean authenticated, int activeRemoteTasks, long latestSeq) {
            if (!isTrustedSnapshot()) {
                return;
            }
            authActive = authenticated;
            SharedPreferences prefs = getSharedPreferences(AgyMonitorService.PREFS_NAME, MODE_PRIVATE);
            if (authenticated) {
                long existingSeq = Math.max(0L, prefs.getLong(AgyMonitorService.KEY_LATEST_SEQ, 0L));
                long nextSeq = latestSeq > 0L ? Math.max(existingSeq, latestSeq) : existingSeq;
                prefs.edit()
                        .putBoolean(AgyMonitorService.KEY_AUTH_ACTIVE, true)
                        .putInt(AgyMonitorService.KEY_ACTIVE_TASKS, Math.max(0, activeRemoteTasks))
                        .putLong(AgyMonitorService.KEY_LATEST_SEQ, nextSeq)
                        .apply();
                runOnUiThread(() -> {
                    if (!isFinishing() && !isDestroyed()) {
                        maybeRequestNotificationPermission(false);
                    }
                });
            } else {
                prefs.edit()
                        .putBoolean(AgyMonitorService.KEY_AUTH_ACTIVE, false)
                        .putInt(AgyMonitorService.KEY_ACTIVE_TASKS, 0)
                        .putLong(AgyMonitorService.KEY_LATEST_SEQ, 0L)
                        .apply();
                monitorServiceStarted = false;
                stopMonitorServiceGracefully();
            }
        }

        @JavascriptInterface
        public String consumePendingConversationId() {
            if (!isTrustedSnapshot()) {
                return "";
            }
            String convId = pendingOpenConversationId.getAndSet("");
            return convId == null ? "" : convId;
        }

        @JavascriptInterface
        public void requestNotificationPermission() {
            if (!isTrustedSnapshot()) {
                return;
            }
            runOnUiThread(() -> {
                if (!isTrustedLiveWebView()) {
                    return;
                }
                maybeRequestNotificationPermission(true);
            });
        }
    }

    private void extractConversationIdFromIntent(Intent intent) {
        if (intent == null) {
            return;
        }
        String convId = intent.getStringExtra(AgyNotificationHelper.EXTRA_CONVERSATION_ID);
        if (convId != null && !convId.trim().isEmpty()) {
            pendingOpenConversationId.set(convId.trim());
        }
    }

    private void dispatchPendingConversationIfReady() {
        final String convId = pendingOpenConversationId.get();
        if (convId == null || convId.isEmpty() || !hasLoadedTrustedPage) {
            return;
        }
        final String safeArg = JSONObject.quote(convId);
        runOnUiThread(() -> {
            if (!isTrustedLiveWebView()) {
                return;
            }
            webView.evaluateJavascript(
                    "(function(){try{if(typeof window.__agyOpenConversation==='function'){window.__agyOpenConversation("
                            + safeArg + ");return true;}return false;}catch(e){return false;}})()",
                    result -> {
                        if ("true".equals(result)) {
                            pendingOpenConversationId.compareAndSet(convId, "");
                        }
                    }
            );
        });
    }

    private void notifyJsAppPause() {
        runOnUiThread(() -> {
            if (!isTrustedLiveWebView()) {
                return;
            }
            webView.evaluateJavascript(
                    "(function(){try{window.__agyOnAppPause&&window.__agyOnAppPause();}catch(e){}})()",
                    null
            );
        });
    }

    private void notifyJsAppResume() {
        runOnUiThread(() -> {
            if (!isTrustedLiveWebView()) {
                return;
            }
            webView.evaluateJavascript(
                    "(function(){try{window.__agyOnAppResume&&window.__agyOnAppResume();}catch(e){}})()",
                    null
            );
        });
    }

    private void maybeRequestNotificationPermission(boolean force) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return;
        }
        if (isFinishing() || isDestroyed()) {
            return;
        }
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                == PackageManager.PERMISSION_GRANTED) {
            return;
        }
        SharedPreferences prefs = getSharedPreferences(AgyMonitorService.PREFS_NAME, MODE_PRIVATE);
        if (!force && prefs.getBoolean(AgyMonitorService.KEY_NOTIF_PERM_REQUESTED, false)) {
            return;
        }
        prefs.edit().putBoolean(AgyMonitorService.KEY_NOTIF_PERM_REQUESTED, true).apply();
        requestPermissions(
                new String[]{Manifest.permission.POST_NOTIFICATIONS},
                REQUEST_CODE_NOTIF_PERMISSION
        );
    }

    private void stopMonitorServiceGracefully() {
        Intent stopIntent = new Intent(this, AgyMonitorService.class);
        stopIntent.setAction(AgyMonitorService.ACTION_STOP);
        try {
            startService(stopIntent);
        } catch (IllegalStateException | SecurityException ignored) {
            try {
                stopService(new Intent(this, AgyMonitorService.class));
            } catch (RuntimeException ignoredStop) {
                // ignore
            }
        }
    }

    private void startNativeAudioRecording() {
        if (isFinishing() || isDestroyed()) {
            return;
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            pendingVoiceAfterPerm = true;
            deliverVoiceState("idle");
            requestPermissions(
                    new String[]{Manifest.permission.RECORD_AUDIO},
                    REQUEST_CODE_VOICE_PERMISSION
            );
            return;
        }

        stopAndDiscardVoiceRecorder();
        pendingVoiceAudioBase64.set("");

        int minBuf = AudioRecord.getMinBufferSize(
                VOICE_SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT
        );
        if (minBuf <= 0) {
            minBuf = 4096;
        }
        int bufSize = Math.max(minBuf * 2, 4096);

        AudioRecord recorder = createInitializedAudioRecord(bufSize);
        if (recorder == null) {
            deliverVoiceError("麦克风初始化失败，请确认未被其他应用占用");
            return;
        }

        try {
            recorder.startRecording();
        } catch (IllegalStateException e) {
            try {
                recorder.release();
            } catch (RuntimeException ignored) {
                // ignore
            }
            deliverVoiceError("无法启动手机麦克风录音，请重试");
            return;
        }

        synchronized (voiceRecordLock) {
            voiceAudioRecord = recorder;
        }
        voiceRecordingCancelled = false;
        voiceRecordingActive = true;
        voiceRecordStartedMs = SystemClock.elapsedRealtime();
        lastRmsSentMs = 0L;
        deliverVoiceState("listening");

        Thread worker = new Thread(() -> runVoiceCaptureLoop(recorder), "agy-voice-rec");
        worker.setDaemon(true);
        voiceRecordThread = worker;
        worker.start();
    }

    private AudioRecord createInitializedAudioRecord(int bufSize) {
        int[] sources = new int[]{
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                MediaRecorder.AudioSource.MIC
        };
        for (int source : sources) {
            AudioRecord candidate = null;
            try {
                candidate = new AudioRecord(
                        source,
                        VOICE_SAMPLE_RATE,
                        AudioFormat.CHANNEL_IN_MONO,
                        AudioFormat.ENCODING_PCM_16BIT,
                        bufSize
                );
                if (candidate.getState() == AudioRecord.STATE_INITIALIZED) {
                    return candidate;
                }
            } catch (SecurityException | IllegalArgumentException ignored) {
                // fall through to next source
            }
            if (candidate != null) {
                try {
                    candidate.release();
                } catch (RuntimeException ignored) {
                    // ignore
                }
            }
        }
        return null;
    }

    private void runVoiceCaptureLoop(AudioRecord recorder) {
        ByteArrayOutputStream pcmOut = new ByteArrayOutputStream(32768);
        short[] frame = new short[640]; // 40ms @ 16kHz -> smooth 25fps RMS metering
        byte[] byteBuf = new byte[frame.length * 2];

        try {
            while (voiceRecordingActive && !voiceRecordingCancelled && !Thread.currentThread().isInterrupted()) {
                int read = recorder.read(frame, 0, frame.length);
                if (read > 0) {
                    double sumSq = 0.0;
                    for (int i = 0; i < read; i++) {
                        short s = frame[i];
                        sumSq += (double) s * (double) s;
                        byteBuf[i * 2] = (byte) (s & 0xff);
                        byteBuf[i * 2 + 1] = (byte) ((s >>> 8) & 0xff);
                    }
                    pcmOut.write(byteBuf, 0, read * 2);

                    long now = SystemClock.elapsedRealtime();
                    if (now - lastRmsSentMs >= VOICE_RMS_INTERVAL_MS) {
                        lastRmsSentMs = now;
                        double rmsNorm = Math.sqrt(sumSq / read) / 32768.0;
                        float boosted = (float) Math.pow(Math.min(1.0, rmsNorm * 6.5), 0.72);
                        float level = Math.max(0.10f, Math.min(1.0f, boosted));
                        deliverVoiceRms(level);
                    }
                } else if (read < 0) {
                    break;
                }

                if (SystemClock.elapsedRealtime() - voiceRecordStartedMs >= VOICE_MAX_DURATION_MS) {
                    voiceRecordingActive = false;
                    deliverVoiceState("recognizing");
                    break;
                }
            }
        } catch (RuntimeException ignored) {
            // exit cleanly
        } finally {
            synchronized (voiceRecordLock) {
                if (voiceAudioRecord == recorder) {
                    voiceAudioRecord = null;
                }
            }
            try {
                if (recorder.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                    recorder.stop();
                }
            } catch (IllegalStateException ignored) {
                // ignore
            }
            try {
                recorder.release();
            } catch (RuntimeException ignored) {
                // ignore
            }
        }

        if (voiceRecordingCancelled) {
            return;
        }
        byte[] pcmBytes = pcmOut.toByteArray();
        if (pcmBytes.length == 0) {
            deliverVoiceError("未采集到声音，请靠近麦克风重试");
            return;
        }
        long durationMs = Math.max(0L, SystemClock.elapsedRealtime() - voiceRecordStartedMs);
        byte[] wavBytes = buildWavBytes(pcmBytes, VOICE_SAMPLE_RATE);
        String b64 = Base64.encodeToString(wavBytes, Base64.NO_WRAP);
        pendingVoiceAudioBase64.set(b64);
        deliverVoiceAudioReady("audio/wav", durationMs);
    }

    private static byte[] buildWavBytes(byte[] pcmData, int sampleRate) {
        int totalAudioLen = pcmData.length;
        int totalDataLen = totalAudioLen + 36;
        int byteRate = sampleRate * 2;
        byte[] out = new byte[44 + totalAudioLen];
        ByteBuffer header = ByteBuffer.wrap(out, 0, 44).order(ByteOrder.LITTLE_ENDIAN);
        header.put(new byte[]{'R', 'I', 'F', 'F'});
        header.putInt(totalDataLen);
        header.put(new byte[]{'W', 'A', 'V', 'E'});
        header.put(new byte[]{'f', 'm', 't', ' '});
        header.putInt(16);
        header.putShort((short) 1); // PCM
        header.putShort((short) 1); // mono
        header.putInt(sampleRate);
        header.putInt(byteRate);
        header.putShort((short) 2);
        header.putShort((short) 16);
        header.put(new byte[]{'d', 'a', 't', 'a'});
        header.putInt(totalAudioLen);
        System.arraycopy(pcmData, 0, out, 44, totalAudioLen);
        return out;
    }

    private void stopAndDiscardVoiceRecorder() {
        voiceRecordingCancelled = true;
        voiceRecordingActive = false;
        pendingVoiceAudioBase64.set("");
        AudioRecord rec;
        synchronized (voiceRecordLock) {
            rec = voiceAudioRecord;
            voiceAudioRecord = null;
        }
        if (rec != null) {
            try {
                if (rec.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                    rec.stop();
                }
            } catch (IllegalStateException ignored) {
                // ignore
            }
            try {
                rec.release();
            } catch (RuntimeException ignored) {
                // ignore
            }
        }
        Thread t = voiceRecordThread;
        voiceRecordThread = null;
        if (t != null && t.isAlive()) {
            t.interrupt();
        }
    }

    @SuppressWarnings("deprecation")
    private void applyImmersiveFullscreen(boolean enabled, boolean landscape) {
        isImmersiveFullscreen = enabled;
        Window window = getWindow();
        if (window != null) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                WindowManager.LayoutParams lp = window.getAttributes();
                lp.layoutInDisplayCutoutMode = enabled
                        ? WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                        : WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT;
                window.setAttributes(lp);
            }
            if (enabled) {
                window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            } else {
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                WindowInsetsController controller = window.getInsetsController();
                if (controller != null) {
                    if (enabled) {
                        controller.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                        controller.setSystemBarsBehavior(
                                WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                        );
                    } else {
                        controller.show(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                    }
                }
            } else {
                View decorView = window.getDecorView();
                if (decorView != null) {
                    int immersiveFlags = View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                            | View.SYSTEM_UI_FLAG_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN;
                    int flags = decorView.getSystemUiVisibility();
                    if (enabled) {
                        flags |= immersiveFlags;
                    } else {
                        flags &= ~immersiveFlags;
                    }
                    decorView.setSystemUiVisibility(flags);
                }
            }
        }

        setRequestedOrientation(
                enabled && landscape
                        ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                        : ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        );

        if (!enabled) {
            applySystemBarTheme(isDarkTheme);
        }
        if (rootContainer != null) {
            rootContainer.requestApplyInsets();
        }
    }

    private void deliverVoiceState(String stateName) {
        final String safeArg = JSONObject.quote(stateName == null ? "idle" : stateName);
        runOnUiThread(() -> {
            if (!isTrustedLiveWebView()) {
                return;
            }
            webView.evaluateJavascript(
                    "(function(){try{window.__agyVoiceState&&window.__agyVoiceState(" + safeArg + ");}catch(e){}})()",
                    null
            );
        });
    }

    private void deliverVoiceRms(float level) {
        final String safeNum = String.format(Locale.US, "%.3f", level);
        runOnUiThread(() -> {
            if (!isTrustedLiveWebView()) {
                return;
            }
            webView.evaluateJavascript(
                    "(function(){try{window.__agyVoiceRms&&window.__agyVoiceRms(" + safeNum + ");}catch(e){}})()",
                    null
            );
        });
    }

    private void deliverVoiceAudioReady(String mimeType, long durationMs) {
        final String safeMime = JSONObject.quote(mimeType == null ? "audio/wav" : mimeType);
        runOnUiThread(() -> {
            if (!isTrustedLiveWebView()) {
                return;
            }
            webView.evaluateJavascript(
                    "(function(){try{window.__agyVoiceAudioReady&&window.__agyVoiceAudioReady("
                            + safeMime + "," + durationMs + ");}catch(e){}})()",
                    null
            );
        });
    }

    private void deliverVoicePartial(String text) {
        final String safeArg = JSONObject.quote(text == null ? "" : text);
        runOnUiThread(() -> {
            if (!isTrustedLiveWebView()) {
                return;
            }
            webView.evaluateJavascript(
                    "(function(){try{window.__agyVoicePartial&&window.__agyVoicePartial(" + safeArg + ");}catch(e){}})()",
                    null
            );
        });
    }

    private void deliverVoiceResult(String text) {
        final String safeArg = JSONObject.quote(text == null ? "" : text);
        runOnUiThread(() -> {
            if (!isTrustedLiveWebView()) {
                return;
            }
            webView.evaluateJavascript(
                    "(function(){try{window.__agyVoiceResult&&window.__agyVoiceResult(" + safeArg + ");}catch(e){}})()",
                    null
            );
        });
    }

    private void deliverVoiceError(String message) {
        final String safeArg = JSONObject.quote(message == null ? "" : message);
        runOnUiThread(() -> {
            if (!isTrustedLiveWebView()) {
                return;
            }
            webView.evaluateJavascript(
                    "(function(){try{window.__agyVoiceError&&window.__agyVoiceError(" + safeArg + ");}catch(e){}})()",
                    null
            );
        });
    }

    private final class AgyWebViewClient extends WebViewClient {

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (request == null || request.getUrl() == null) {
                return true;
            }
            Uri uri = request.getUrl();
            String urlStr = uri.toString();
            if (showingOfflinePage && OFFLINE_SETTINGS_ACTION.equals(urlStr)) {
                runOnUiThread(MainActivity.this::showServerUrlDialog);
                return true;
            }
            String scheme = uri.getScheme();
            if (scheme == null) {
                return true;
            }
            String lowerScheme = scheme.toLowerCase(Locale.ROOT);

            // Strict allowlist: ONLY configured HTTPS host (ALLOWED_HOST) may load inside the privileged WebView
            if (isAllowedOrigin(uri)) {
                if (showingOfflinePage) {
                    showingOfflinePage = false;
                    currentPageUrl = uri.toString();
                    trustedOriginActive = true;
                    view.loadUrl(uri.toString());
                    return true;
                }
                return false;
            }

            // External web links open cleanly in the system default browser
            if ("https".equals(lowerScheme) || "http".equals(lowerScheme)) {
                openExternalBrowser(uri);
                return true;
            }

            // Block javascript:, file:, intent:, content:, data:, and all other schemes
            return true;
        }

        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            super.onPageStarted(view, url, favicon);
            if (!showingOfflinePage) {
                mainFrameErrorOccurred = false;
                currentPageUrl = url != null ? url : "";
                trustedOriginActive = isAllowedUrl(currentPageUrl);
            }
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            super.onPageFinished(view, url);
            if (!showingOfflinePage) {
                currentPageUrl = url != null ? url : "";
                trustedOriginActive = isAllowedUrl(currentPageUrl);
                if (trustedOriginActive && !mainFrameErrorOccurred) {
                    hasLoadedTrustedPage = true;
                    dispatchPendingConversationIfReady();
                }
                if (trustedOriginActive && clearHistoryAfterRecovery) {
                    view.clearHistory();
                    clearHistoryAfterRecovery = false;
                }
                CookieManager.getInstance().flush();
            }
        }

        @Override
        public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
            super.doUpdateVisitedHistory(view, url, isReload);
            if (!showingOfflinePage) {
                currentPageUrl = url != null ? url : "";
                trustedOriginActive = isAllowedUrl(currentPageUrl);
            }
        }

        @Override
        public void onReceivedError(
                WebView view,
                WebResourceRequest request,
                WebResourceError error
        ) {
            if (request != null && request.isForMainFrame()) {
                if (hasLoadedTrustedPage) {
                    notifyJsAppResume();
                } else {
                    mainFrameErrorOccurred = true;
                    showOfflinePage("当前网络信号较弱或暂时离线，请检查网络连接后重试。");
                }
            }
        }

        @Override
        public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            // Never bypass TLS certificate errors
            handler.cancel();
            if (error != null && isAllowedUrl(error.getUrl())) {
                showOfflinePage("安全证书校验未通过，已自动拦截不安全连接。");
            }
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            if (view != webView) {
                return false;
            }
            hasLoadedTrustedPage = false;
            mainFrameErrorOccurred = false;
            if (rootContainer != null) {
                rootContainer.removeView(webView);
            }
            webView.destroy();
            webView = createHardenedWebView();
            if (rootContainer != null) {
                rootContainer.addView(webView, new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT
                ));
            }
            loadAppUrl();
            return true;
        }
    }

    private final class AgyWebChromeClient extends WebChromeClient {

        @Override
        @SuppressWarnings("deprecation")
        public boolean onShowFileChooser(
                WebView view,
                ValueCallback<Uri[]> callback,
                FileChooserParams fileChooserParams
        ) {
            if (filePathCallback != null) {
                filePathCallback.onReceiveValue(null);
                filePathCallback = null;
            }
            filePathCallback = callback;

            Intent contentIntent = new Intent(Intent.ACTION_GET_CONTENT);
            contentIntent.addCategory(Intent.CATEGORY_OPENABLE);

            List<String> validMimeTypes = extractMimeTypes(fileChooserParams);
            if (validMimeTypes.isEmpty() || validMimeTypes.contains("*/*")) {
                contentIntent.setType("*/*");
            } else if (validMimeTypes.size() == 1) {
                contentIntent.setType(validMimeTypes.get(0));
            } else {
                contentIntent.setType("*/*");
                contentIntent.putExtra(
                        Intent.EXTRA_MIME_TYPES,
                        validMimeTypes.toArray(new String[0])
                );
            }

            if (fileChooserParams != null
                    && fileChooserParams.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
                contentIntent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
            }

            try {
                Intent chooser = Intent.createChooser(contentIntent, "选择文件或图片");
                startActivityForResult(chooser, REQUEST_CODE_FILE_CHOOSER);
                return true;
            } catch (ActivityNotFoundException e) {
                filePathCallback.onReceiveValue(null);
                filePathCallback = null;
                Toast.makeText(MainActivity.this, "未找到系统文件选择器", Toast.LENGTH_SHORT).show();
                return false;
            }
        }

        private List<String> extractMimeTypes(FileChooserParams params) {
            List<String> result = new ArrayList<>();
            if (params == null || params.getAcceptTypes() == null) {
                return result;
            }
            MimeTypeMap mimeMap = MimeTypeMap.getSingleton();
            for (String raw : params.getAcceptTypes()) {
                if (raw == null) {
                    continue;
                }
                for (String token : raw.split(",")) {
                    String item = token.trim().toLowerCase(Locale.ROOT);
                    if (item.isEmpty()) {
                        continue;
                    }
                    if (item.contains("/")) {
                        if (!result.contains(item)) {
                            result.add(item);
                        }
                    } else if (item.startsWith(".") && item.length() > 1) {
                        String mapped = mimeMap.getMimeTypeFromExtension(item.substring(1));
                        if (mapped != null && !mapped.isEmpty() && !result.contains(mapped)) {
                            result.add(mapped);
                        }
                    }
                }
            }
            return result;
        }

        @Override
        public void onPermissionRequest(PermissionRequest request) {
            if (request == null || !isAllowedOrigin(request.getOrigin())) {
                if (request != null) {
                    request.deny();
                }
                return;
            }

            boolean wantsAudio = false;
            String[] resources = request.getResources();
            if (resources != null) {
                for (String resource : resources) {
                    if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) {
                        wantsAudio = true;
                        break;
                    }
                }
            }

            if (!wantsAudio) {
                request.deny();
                return;
            }

            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) {
                    request.deny();
                    return;
                }
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                        == PackageManager.PERMISSION_GRANTED) {
                    request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                } else {
                    if (pendingPermissionRequest != null) {
                        pendingPermissionRequest.deny();
                    }
                    pendingPermissionRequest = request;
                    requestPermissions(
                            new String[]{Manifest.permission.RECORD_AUDIO},
                            REQUEST_CODE_AUDIO_PERMISSION
                    );
                }
            });
        }

        @Override
        public void onPermissionRequestCanceled(PermissionRequest request) {
            if (pendingPermissionRequest == request) {
                pendingPermissionRequest = null;
            }
        }

        @Override
        public void onGeolocationPermissionsShowPrompt(
                String origin,
                GeolocationPermissions.Callback callback
        ) {
            if (callback != null) {
                callback.invoke(origin, false, false);
            }
        }
    }

    private static String buildOfflineHtml(boolean dark, String subtitle, String currentTargetUrl) {
        String bg = dark ? "#141413" : "#F7F5F0";
        String cardBg = dark ? "#1E1D1B" : "#FFFFFF";
        String border = dark ? "rgba(255,255,255,0.08)" : "rgba(28,25,23,0.08)";
        String titleColor = dark ? "#F7F5F0" : "#1C1917";
        String subColor = dark ? "#A8A29E" : "#57534E";
        String btnBg = dark ? "#F7F5F0" : "#1C1917";
        String btnFg = dark ? "#141413" : "#F7F5F0";
        String secBtnBg = dark ? "rgba(255,255,255,0.07)" : "rgba(28,25,23,0.06)";
        String safeSub = subtitle == null ? "请检查网络连接后重试。" : subtitle
                .replace("&", "&amp;")
                .replace("<", "&lt;")
                .replace(">", "&gt;");
        String safeTarget = (currentTargetUrl == null ? "" : currentTargetUrl)
                .replace("&", "&amp;")
                .replace("<", "&lt;")
                .replace(">", "&gt;")
                .replace("\"", "&quot;");

        return "<!DOCTYPE html>"
                + "<html lang=\"zh-CN\"><head>"
                + "<meta charset=\"utf-8\">"
                + "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">"
                + "<title>AGY</title>"
                + "<style>"
                + "*{box-sizing:border-box;-webkit-tap-highlight-color:transparent;}"
                + "html,body{margin:0;height:100%;background:" + bg + ";color:" + titleColor
                + ";font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Noto Sans SC',sans-serif;}"
                + "body{display:flex;align-items:center;justify-content:center;padding:24px;}"
                + ".card{width:100%;max-width:340px;background:" + cardBg + ";border:1px solid " + border
                + ";border-radius:24px;padding:32px 24px;text-align:center;"
                + "box-shadow:0 10px 30px rgba(28,25,23,0.06);}"
                + ".logo{width:64px;height:64px;margin:0 auto 20px;display:block;}"
                + "h1{margin:0 0 10px;font-size:20px;font-weight:600;letter-spacing:-0.01em;}"
                + "p{margin:0 0 10px;font-size:14px;line-height:1.6;color:" + subColor + ";}"
                + ".target{margin:0 0 24px;font-size:12px;color:" + subColor + ";word-break:break-all;font-family:monospace;}"
                + ".btn{display:inline-flex;align-items:center;justify-content:center;width:100%;height:48px;"
                + "border-radius:14px;background:" + btnBg + ";color:" + btnFg
                + ";text-decoration:none;font-size:15px;font-weight:600;letter-spacing:0.01em;}"
                + ".btn-sec{margin-top:10px;background:" + secBtnBg + ";color:" + titleColor + ";}"
                + ".btn:active{opacity:0.86;transform:scale(0.99);}"
                + "</style></head><body>"
                + "<main class=\"card\">"
                + "<svg class=\"logo\" viewBox=\"0 0 512 512\" aria-hidden=\"true\">"
                + "<rect width=\"512\" height=\"512\" rx=\"116\" fill=\"#1C1917\"/>"
                + "<path d=\"M256 116 L364 382 L316 382 L292 318 L220 318 L196 382 L148 382 Z M256 196 L234 274 L278 274 Z\" fill=\"#F7F5F0\"/>"
                + "<circle cx=\"366\" cy=\"146\" r=\"24\" fill=\"#C25934\"/>"
                + "</svg>"
                + "<h1>暂时无法连接到 AGY</h1>"
                + "<p>" + safeSub + "</p>"
                + "<div class=\"target\">" + safeTarget + "</div>"
                + "<a class=\"btn\" href=\"" + safeTarget + "\">重新连接</a>"
                + "<a class=\"btn btn-sec\" href=\"" + OFFLINE_SETTINGS_ACTION + "\">设置服务器域名</a>"
                + "</main>"
                + "<script>window.addEventListener('online',function(){window.location.href='" + safeTarget + "';});</script>"
                + "</body></html>";
    }
}
