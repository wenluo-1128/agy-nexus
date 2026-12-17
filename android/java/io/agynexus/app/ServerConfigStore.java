package io.agynexus.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;

import java.util.Locale;
import java.util.regex.Pattern;

final class ServerConfigStore {

    static final String PREFS_NAME = "agy_prefs";
    static final String KEY_SERVER_URL = "server_url";
    static final String ALLOWED_SCHEME = "https";

    private static final Pattern HOST_LABEL_PATTERN = Pattern.compile(
            "^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$",
            Pattern.CASE_INSENSITIVE
    );

    static final class ServerTarget {
        final String url;
        final String host;
        final int port;

        ServerTarget(String url, String host, int port) {
            this.url = url;
            this.host = host;
            this.port = port;
        }
    }

    private ServerConfigStore() {}

    static String getDefaultUrl() {
        ServerTarget norm = normalize(AppConfig.APP_URL);
        return norm != null ? norm.url : AppConfig.APP_URL;
    }

    static ServerTarget getActive(Context context) {
        if (context != null) {
            SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            String saved = prefs.getString(KEY_SERVER_URL, "");
            ServerTarget norm = normalize(saved);
            if (norm != null) {
                return norm;
            }
        }
        ServerTarget def = normalize(AppConfig.APP_URL);
        if (def != null) {
            return def;
        }
        return new ServerTarget(AppConfig.APP_URL, AppConfig.ALLOWED_HOST, 443);
    }

    static ServerTarget save(Context context, String rawUrl) {
        ServerTarget norm = normalize(rawUrl);
        if (norm == null || context == null) {
            return null;
        }
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit().putString(KEY_SERVER_URL, norm.url).apply();
        return norm;
    }

    static ServerTarget reset(Context context) {
        if (context != null) {
            SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            prefs.edit().remove(KEY_SERVER_URL).apply();
        }
        return getActive(context);
    }

    static ServerTarget normalize(String raw) {
        if (raw == null) {
            return null;
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty()) {
            return null;
        }
        for (int i = 0; i < trimmed.length(); i++) {
            if (Character.isWhitespace(trimmed.charAt(i))) {
                return null;
            }
        }
        String lower = trimmed.toLowerCase(Locale.ROOT);
        if (lower.startsWith("http://") || "http:".equals(lower)) {
            return null;
        }
        if (trimmed.contains("://") && !lower.startsWith("https://")) {
            return null;
        }
        if (!trimmed.contains("://") && (lower.startsWith("javascript:")
                || lower.startsWith("data:")
                || lower.startsWith("file:")
                || lower.startsWith("about:")
                || lower.startsWith("blob:")
                || lower.startsWith("intent:"))) {
            return null;
        }
        String candidate = lower.startsWith("https://") ? trimmed : ("https://" + trimmed);
        Uri uri;
        try {
            uri = Uri.parse(candidate);
        } catch (RuntimeException e) {
            return null;
        }
        if (uri == null || !ALLOWED_SCHEME.equalsIgnoreCase(uri.getScheme())) {
            return null;
        }
        if (uri.getUserInfo() != null && !uri.getUserInfo().isEmpty()) {
            return null;
        }
        String rawHost = uri.getHost();
        if (rawHost == null || !HOST_LABEL_PATTERN.matcher(rawHost).matches()) {
            return null;
        }
        String host = rawHost.toLowerCase(Locale.ROOT);
        int port = uri.getPort();
        if (port != -1 && (port < 1 || port > 65535)) {
            return null;
        }
        int effectivePort = port == -1 ? 443 : port;
        String portSuffix = effectivePort == 443 ? "" : (":" + effectivePort);
        return new ServerTarget("https://" + host + portSuffix + "/", host, effectivePort);
    }

    static boolean isAllowedOrigin(ServerTarget target, Uri uri) {
        if (target == null || uri == null) {
            return false;
        }
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (!ALLOWED_SCHEME.equalsIgnoreCase(scheme)) {
            return false;
        }
        if (!target.host.equalsIgnoreCase(host)) {
            return false;
        }
        int port = uri.getPort();
        int effectivePort = port == -1 ? 443 : port;
        if (effectivePort != target.port) {
            return false;
        }
        String userInfo = uri.getUserInfo();
        return userInfo == null || userInfo.isEmpty();
    }

    static boolean isAllowedUrl(ServerTarget target, String url) {
        if (target == null || url == null || url.isEmpty()) {
            return false;
        }
        try {
            Uri uri = Uri.parse(url);
            return isAllowedOrigin(target, uri);
        } catch (RuntimeException e) {
            return false;
        }
    }
}
