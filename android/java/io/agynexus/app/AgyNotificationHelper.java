package io.agynexus.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;

import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.concurrent.atomic.AtomicInteger;

public final class AgyNotificationHelper {

    public static final String CHANNEL_TASK_DONE = "agy_task_done";
    public static final String CHANNEL_BG_SYNC = "agy_bg_sync";
    public static final String EXTRA_CONVERSATION_ID = "io.agynexus.app.EXTRA_CONVERSATION_ID";
    public static final int FOREGROUND_NOTIF_ID = 1001;

    private static final int MAX_DEDUP_IDS = 100;
    private static final int COLOR_TERRACOTTA = 0xFFC25934;
    private static final long[] TASK_VIBRATION_PATTERN = new long[]{0L, 220L, 120L, 220L};

    private static final Object DEDUP_LOCK = new Object();
    private static final LinkedHashSet<String> RECENT_EVENT_IDS = new LinkedHashSet<>();
    private static final AtomicInteger FALLBACK_NOTIF_SEQ = new AtomicInteger(2000);

    private AgyNotificationHelper() {}

    public static void ensureChannels(Context ctx) {
        if (ctx == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null) {
            return;
        }

        if (nm.getNotificationChannel(CHANNEL_TASK_DONE) == null) {
            NotificationChannel taskDone = new NotificationChannel(
                    CHANNEL_TASK_DONE,
                    "远程任务完成通知",
                    NotificationManager.IMPORTANCE_HIGH
            );
            taskDone.setDescription("远程任务完成或需要处理时弹出高优横幅提醒");
            taskDone.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            taskDone.setShowBadge(true);
            taskDone.enableLights(true);
            taskDone.setLightColor(COLOR_TERRACOTTA);
            taskDone.enableVibration(true);
            taskDone.setVibrationPattern(TASK_VIBRATION_PATTERN);

            Uri soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
            if (soundUri != null) {
                AudioAttributes attrs = new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build();
                taskDone.setSound(soundUri, attrs);
            }
            nm.createNotificationChannel(taskDone);
        }

        if (nm.getNotificationChannel(CHANNEL_BG_SYNC) == null) {
            NotificationChannel bgSync = new NotificationChannel(
                    CHANNEL_BG_SYNC,
                    "后台状态监听",
                    NotificationManager.IMPORTANCE_LOW
            );
            bgSync.setDescription("保持后台安全监听远程任务状态");
            bgSync.setSound(null, null);
            bgSync.enableVibration(false);
            bgSync.enableLights(false);
            bgSync.setShowBadge(false);
            bgSync.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            nm.createNotificationChannel(bgSync);
        }
    }

    public static boolean hasNotificationPermission(Context ctx) {
        if (ctx == null) {
            return false;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return ctx.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                    == PackageManager.PERMISSION_GRANTED;
        }
        return true;
    }

    public static void showTaskCompletedNotification(
            Context ctx,
            String eventId,
            String conversationId,
            String title,
            String summary
    ) {
        if (ctx == null) {
            return;
        }
        Context appCtx = ctx.getApplicationContext();
        ensureChannels(appCtx);

        if (!hasNotificationPermission(appCtx)) {
            return;
        }

        String normalizedEventId = eventId == null ? "" : eventId.trim();
        if (!normalizedEventId.isEmpty() && !markEventIfNew(normalizedEventId)) {
            return;
        }

        NotificationManager nm = appCtx.getSystemService(NotificationManager.class);
        if (nm == null) {
            return;
        }

        String safeTitle = (title == null || title.trim().isEmpty())
                ? "远程任务已完成"
                : title.trim();
        String safeSummary = (summary == null || summary.trim().isEmpty())
                ? "点击进入 AGY 查看最新回复"
                : summary.trim();
        String safeConvId = conversationId == null ? "" : conversationId.trim();

        int notifId = resolveNotificationId(normalizedEventId);

        Intent launchIntent = new Intent(appCtx, MainActivity.class);
        launchIntent.setAction(Intent.ACTION_MAIN);
        launchIntent.addCategory(Intent.CATEGORY_LAUNCHER);
        launchIntent.addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK
                        | Intent.FLAG_ACTIVITY_SINGLE_TOP
                        | Intent.FLAG_ACTIVITY_CLEAR_TOP
        );
        if (!safeConvId.isEmpty()) {
            launchIntent.putExtra(EXTRA_CONVERSATION_ID, safeConvId);
        }

        PendingIntent contentIntent = PendingIntent.getActivity(
                appCtx,
                notifId,
                launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Notification.Builder builder = new Notification.Builder(appCtx, CHANNEL_TASK_DONE)
                .setSmallIcon(R.drawable.ic_stat_agy)
                .setColor(COLOR_TERRACOTTA)
                .setContentTitle(safeTitle)
                .setContentText(safeSummary)
                .setStyle(new Notification.BigTextStyle()
                        .setBigContentTitle(safeTitle)
                        .bigText(safeSummary))
                .setContentIntent(contentIntent)
                .setAutoCancel(true)
                .setCategory(Notification.CATEGORY_MESSAGE)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setWhen(System.currentTimeMillis())
                .setShowWhen(true);

        try {
            nm.notify(notifId, builder.build());
        } catch (SecurityException ignored) {
            // Gracefully degrade if system revoked notification permission mid-flight
        }
    }

    public static Notification buildForegroundServiceNotification(Context ctx) {
        Context appCtx = ctx.getApplicationContext();
        ensureChannels(appCtx);

        Intent launchIntent = new Intent(appCtx, MainActivity.class);
        launchIntent.setAction(Intent.ACTION_MAIN);
        launchIntent.addCategory(Intent.CATEGORY_LAUNCHER);
        launchIntent.addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK
                        | Intent.FLAG_ACTIVITY_SINGLE_TOP
                        | Intent.FLAG_ACTIVITY_CLEAR_TOP
        );

        PendingIntent contentIntent = PendingIntent.getActivity(
                appCtx,
                FOREGROUND_NOTIF_ID,
                launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        Notification.Builder builder = new Notification.Builder(appCtx, CHANNEL_BG_SYNC)
                .setSmallIcon(R.drawable.ic_stat_agy)
                .setColor(COLOR_TERRACOTTA)
                .setContentTitle("AGY 后台监听中")
                .setContentText("正在接收远程任务完成通知")
                .setContentIntent(contentIntent)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(Notification.CATEGORY_SERVICE)
                .setVisibility(Notification.VISIBILITY_PUBLIC);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }

        return builder.build();
    }

    private static boolean markEventIfNew(String eventId) {
        synchronized (DEDUP_LOCK) {
            if (RECENT_EVENT_IDS.contains(eventId)) {
                return false;
            }
            while (RECENT_EVENT_IDS.size() >= MAX_DEDUP_IDS) {
                Iterator<String> it = RECENT_EVENT_IDS.iterator();
                if (it.hasNext()) {
                    it.next();
                    it.remove();
                } else {
                    break;
                }
            }
            RECENT_EVENT_IDS.add(eventId);
            return true;
        }
    }

    private static int resolveNotificationId(String eventId) {
        if (eventId != null && !eventId.isEmpty()) {
            return 10000 + (eventId.hashCode() & 0x0FFFFFFF);
        }
        int next = FALLBACK_NOTIF_SEQ.getAndIncrement();
        if (next > 9999) {
            FALLBACK_NOTIF_SEQ.compareAndSet(next + 1, 2000);
        }
        return next;
    }
}
