package io.agynexus.app;

import android.app.Notification;
import android.app.Service;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.SystemClock;
import android.webkit.CookieManager;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import javax.net.ssl.HttpsURLConnection;

public class AgyMonitorService extends Service {

    public static final String PREFS_NAME = "agy_monitor_prefs";
    public static final String KEY_AUTH_ACTIVE = "auth_active";
    public static final String KEY_ACTIVE_TASKS = "active_tasks";
    public static final String KEY_LATEST_SEQ = "latest_seq";
    public static final String KEY_NOTIF_PERM_REQUESTED = "notif_perm_requested";

    public static final String ACTION_START_OR_UPDATE = "io.agynexus.app.action.START_OR_UPDATE";
    public static final String ACTION_STOP = "io.agynexus.app.action.STOP";

    private static final String USER_AGENT = "AGYAndroid/1.4.2";

    private static final long POLL_INTERVAL_ACTIVE_MS = 4000L;
    private static final long POLL_INTERVAL_IDLE_MS = 15000L;
    private static final long IDLE_AUTO_STOP_MS = 30L * 60L * 1000L;
    private static final int CONNECT_TIMEOUT_MS = 10000;
    private static final int READ_TIMEOUT_MS = 10000;
    private static final int MAX_RESPONSE_BYTES = 1024 * 1024;

    private final Object schedulerLock = new Object();
    private final AtomicBoolean serviceStopped = new AtomicBoolean(false);

    private ScheduledExecutorService executor;
    private ScheduledFuture<?> pendingPoll;
    private boolean foregroundStarted = false;
    private long idleSinceElapsedMs = 0L;
    private long pollGeneration = 0L;

    @Override
    public void onCreate() {
        super.onCreate();
        AgyNotificationHelper.ensureChannels(this);
        serviceStopped.set(false);
        executor = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "agy-bg-monitor");
            t.setDaemon(true);
            return t;
        });
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_START_OR_UPDATE;
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        boolean authActive = prefs.getBoolean(KEY_AUTH_ACTIVE, false);

        if (ACTION_STOP.equals(action) || !authActive) {
            if (!foregroundStarted) {
                tryStartForeground();
            }
            stopGracefully(startId);
            return START_NOT_STICKY;
        }

        if (!foregroundStarted) {
            if (!tryStartForeground()) {
                stopGracefully(startId);
                return START_NOT_STICKY;
            }
        }

        serviceStopped.set(false);
        int activeTasks = prefs.getInt(KEY_ACTIVE_TASKS, 0);
        if (activeTasks > 0) {
            idleSinceElapsedMs = 0L;
        }
        scheduleNextPoll(0L);
        return START_NOT_STICKY;
    }

    @Override
    public void onTimeout(int startId) {
        handleSystemTimeout(startId);
    }

    @Override
    public void onTimeout(int startId, int fgsType) {
        handleSystemTimeout(startId);
    }

    private void handleSystemTimeout(int startId) {
        stopGracefully(startId);
    }

    @Override
    public void onDestroy() {
        serviceStopped.set(true);
        shutdownExecutor();
        stopForegroundCompat();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private boolean tryStartForeground() {
        try {
            Notification notif = AgyNotificationHelper.buildForegroundServiceNotification(this);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(
                        AgyNotificationHelper.FOREGROUND_NOTIF_ID,
                        notif,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                );
            } else {
                startForeground(AgyNotificationHelper.FOREGROUND_NOTIF_ID, notif);
            }
            foregroundStarted = true;
            return true;
        } catch (RuntimeException ignored) {
            foregroundStarted = false;
            return false;
        }
    }

    private void stopForegroundCompat() {
        if (foregroundStarted) {
            foregroundStarted = false;
            try {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } catch (RuntimeException ignored) {
                // ignore
            }
        }
    }

    private void stopGracefully(int startId) {
        serviceStopped.set(true);
        shutdownExecutor();
        stopForegroundCompat();
        if (startId > 0) {
            stopSelf(startId);
        } else {
            stopSelf();
        }
    }

    private void shutdownExecutor() {
        synchronized (schedulerLock) {
            pollGeneration++;
            if (pendingPoll != null) {
                pendingPoll.cancel(true);
                pendingPoll = null;
            }
            if (executor != null) {
                executor.shutdownNow();
                executor = null;
            }
        }
    }

    private void scheduleNextPoll(long delayMs) {
        synchronized (schedulerLock) {
            if (serviceStopped.get() || executor == null || executor.isShutdown()) {
                return;
            }
            if (pendingPoll != null) {
                pendingPoll.cancel(false);
                pendingPoll = null;
            }
            final long gen = ++pollGeneration;
            pendingPoll = executor.schedule(
                    () -> runPollCycle(gen),
                    Math.max(0L, delayMs),
                    TimeUnit.MILLISECONDS
            );
        }
    }

    private void runPollCycle(long gen) {
        if (serviceStopped.get()) {
            return;
        }
        synchronized (schedulerLock) {
            if (gen != pollGeneration) {
                return;
            }
        }

        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        if (!prefs.getBoolean(KEY_AUTH_ACTIVE, false)) {
            stopGracefully(0);
            return;
        }

        long sinceSeq = Math.max(0L, prefs.getLong(KEY_LATEST_SEQ, 0L));
        int activeTasks = Math.max(0, prefs.getInt(KEY_ACTIVE_TASKS, 0));
        boolean receivedEvents = false;

        ServerConfigStore.ServerTarget target = ServerConfigStore.getActive(this);

        HttpURLConnection rawConn = null;
        try {
            URL url = new URL(target.url + "api/notifications/pending?sinceSeq=" + sinceSeq);
            int reqPort = url.getPort() == -1 ? 443 : url.getPort();
            if (!"https".equalsIgnoreCase(url.getProtocol())
                    || !target.host.equalsIgnoreCase(url.getHost())
                    || reqPort != target.port) {
                stopGracefully(0);
                return;
            }

            rawConn = (HttpURLConnection) url.openConnection();
            if (!(rawConn instanceof HttpsURLConnection)) {
                stopGracefully(0);
                return;
            }

            HttpsURLConnection conn = (HttpsURLConnection) rawConn;
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("User-Agent", USER_AGENT);

            String cookie = null;
            try {
                cookie = CookieManager.getInstance().getCookie(target.url);
            } catch (RuntimeException ignored) {
                cookie = null;
            }
            if (cookie != null && !cookie.isEmpty()) {
                conn.setRequestProperty("Cookie", cookie);
            }

            int statusCode = conn.getResponseCode();
            if (statusCode == HttpURLConnection.HTTP_UNAUTHORIZED) {
                prefs.edit()
                        .putBoolean(KEY_AUTH_ACTIVE, false)
                        .putInt(KEY_ACTIVE_TASKS, 0)
                        .apply();
                stopGracefully(0);
                return;
            }

            if (statusCode >= 200 && statusCode < 300) {
                String body = readStreamLimited(conn.getInputStream());
                if (body != null && !body.isEmpty()) {
                    PollUpdate update = handlePendingJson(body, sinceSeq);
                    if (update != null) {
                        SharedPreferences.Editor editor = prefs.edit();
                        boolean changed = false;
                        if (update.nextSeq > sinceSeq) {
                            editor.putLong(KEY_LATEST_SEQ, update.nextSeq);
                            changed = true;
                        }
                        if (update.hasActiveTasks) {
                            activeTasks = Math.max(0, update.activeTasks);
                            editor.putInt(KEY_ACTIVE_TASKS, activeTasks);
                            changed = true;
                        }
                        if (changed) {
                            editor.apply();
                        }
                        receivedEvents = update.eventCount > 0;
                    }
                }
            }
        } catch (IOException | JSONException | RuntimeException ignored) {
            // Transient network or parse error: retain auth state and retry on schedule
        } finally {
            if (rawConn != null) {
                rawConn.disconnect();
            }
        }

        if (serviceStopped.get()) {
            return;
        }

        if (!prefs.getBoolean(KEY_AUTH_ACTIVE, false)) {
            stopGracefully(0);
            return;
        }

        long now = SystemClock.elapsedRealtime();
        if (activeTasks > 0 || receivedEvents) {
            idleSinceElapsedMs = 0L;
        } else {
            if (idleSinceElapsedMs == 0L) {
                idleSinceElapsedMs = now;
            } else if (now - idleSinceElapsedMs >= IDLE_AUTO_STOP_MS) {
                prefs.edit().putInt(KEY_ACTIVE_TASKS, 0).apply();
                stopGracefully(0);
                return;
            }
        }

        long nextDelayMs = activeTasks > 0 ? POLL_INTERVAL_ACTIVE_MS : POLL_INTERVAL_IDLE_MS;
        scheduleNextPoll(nextDelayMs);
    }

    private PollUpdate handlePendingJson(String body, long currentSeq) throws JSONException {
        JSONObject root = new JSONObject(body);

        long nextSeq = currentSeq;
        if (root.has("latestSeq") && !root.isNull("latestSeq")) {
            nextSeq = Math.max(nextSeq, root.optLong("latestSeq", currentSeq));
        } else if (root.has("latest_seq") && !root.isNull("latest_seq")) {
            nextSeq = Math.max(nextSeq, root.optLong("latest_seq", currentSeq));
        } else if (root.has("nextSeq") && !root.isNull("nextSeq")) {
            nextSeq = Math.max(nextSeq, root.optLong("nextSeq", currentSeq));
        } else if (root.has("seq") && !root.isNull("seq")) {
            nextSeq = Math.max(nextSeq, root.optLong("seq", currentSeq));
        }

        boolean hasActiveTasks = false;
        int activeTasks = 0;
        if (root.has("activeTasks") && !root.isNull("activeTasks")) {
            hasActiveTasks = true;
            activeTasks = root.optInt("activeTasks", 0);
        } else if (root.has("active_tasks") && !root.isNull("active_tasks")) {
            hasActiveTasks = true;
            activeTasks = root.optInt("active_tasks", 0);
        } else if (root.has("activeRemoteTasks") && !root.isNull("activeRemoteTasks")) {
            hasActiveTasks = true;
            activeTasks = root.optInt("activeRemoteTasks", 0);
        } else if (root.has("active_remote_tasks") && !root.isNull("active_remote_tasks")) {
            hasActiveTasks = true;
            activeTasks = root.optInt("active_remote_tasks", 0);
        }

        JSONArray events = root.optJSONArray("events");
        if (events == null) {
            events = root.optJSONArray("notifications");
        }
        if (events == null) {
            events = root.optJSONArray("items");
        }

        int eventCount = 0;
        if (events != null) {
            for (int i = 0; i < events.length(); i++) {
                JSONObject item = events.optJSONObject(i);
                if (item == null) {
                    continue;
                }
                long itemSeq = item.optLong("seq", 0L);
                if (itemSeq > nextSeq) {
                    nextSeq = itemSeq;
                }

                String eventId = firstNonEmpty(
                        item.optString("eventId", ""),
                        item.optString("event_id", ""),
                        item.optString("id", "")
                );
                if (eventId.isEmpty() && itemSeq > 0L) {
                    eventId = "seq-" + itemSeq;
                }
                String conversationId = firstNonEmpty(
                        item.optString("conversationId", ""),
                        item.optString("conversation_id", ""),
                        item.optString("convId", "")
                );
                String title = firstNonEmpty(
                        item.optString("title", ""),
                        item.optString("conversationTitle", ""),
                        item.optString("subject", "")
                );
                String summary = firstNonEmpty(
                        item.optString("summary", ""),
                        item.optString("message", ""),
                        item.optString("body", ""),
                        item.optString("text", ""),
                        item.optString("preview", "")
                );

                AgyNotificationHelper.showTaskCompletedNotification(
                        this,
                        eventId,
                        conversationId,
                        title,
                        summary
                );
                eventCount++;
            }
        }

        return new PollUpdate(nextSeq, hasActiveTasks, activeTasks, eventCount);
    }

    private static String firstNonEmpty(String... candidates) {
        if (candidates == null) {
            return "";
        }
        for (String c : candidates) {
            if (c != null) {
                String trimmed = c.trim();
                if (!trimmed.isEmpty() && !"null".equalsIgnoreCase(trimmed)) {
                    return trimmed;
                }
            }
        }
        return "";
    }

    private static String readStreamLimited(InputStream is) throws IOException {
        if (is == null) {
            return "";
        }
        try (InputStream in = is; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[4096];
            int total = 0;
            int n;
            while ((n = in.read(buf)) != -1) {
                if (total + n > MAX_RESPONSE_BYTES) {
                    out.write(buf, 0, MAX_RESPONSE_BYTES - total);
                    break;
                }
                out.write(buf, 0, n);
                total += n;
            }
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    private static final class PollUpdate {
        final long nextSeq;
        final boolean hasActiveTasks;
        final int activeTasks;
        final int eventCount;

        PollUpdate(long nextSeq, boolean hasActiveTasks, int activeTasks, int eventCount) {
            this.nextSeq = nextSeq;
            this.hasActiveTasks = hasActiveTasks;
            this.activeTasks = activeTasks;
            this.eventCount = eventCount;
        }
    }
}
