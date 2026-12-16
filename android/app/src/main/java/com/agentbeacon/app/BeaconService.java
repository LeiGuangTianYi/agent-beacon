package com.agentbeacon.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.Reader;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.Set;

/**
 * Keeps a foreground SSE connection to the Agent Beacon PC server and turns
 * incoming notifications into Android system notifications.
 */
public class BeaconService extends Service {

    public static final String PREFS = "beacon";
    public static final String ACTION_START = "com.agentbeacon.app.action.START";
    public static final String ACTION_RESTART = "com.agentbeacon.app.action.RESTART";
    public static final String ACTION_STOP = "com.agentbeacon.app.action.STOP";
    public static final String ACTION_STATUS = "com.agentbeacon.app.action.STATUS";
    public static final String EXTRA_STATE = "state";
    public static final String EXTRA_DETAIL = "detail";

    public static final int ALERT_ID_BASE = 1000;
    static final String CHANNEL_ALERTS = "beacon_alerts";
    static final String CHANNEL_STATUS = "beacon_status";

    private static final String TAG = "AgentBeacon";
    private static final int FOREGROUND_ID = 1;

    private NotificationManager notificationManager;
    private SharedPreferences prefs;
    private volatile boolean running;
    private volatile long loopGeneration;
    private volatile HttpURLConnection activeConnection;
    private Thread worker;
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private boolean foregroundStarted;

    private final Set<Integer> alertedIds = new LinkedHashSet<>();

    @Override
    public void onCreate() {
        super.onCreate();
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        notificationManager = getSystemService(NotificationManager.class);
        createChannels();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null && intent.getAction() != null ? intent.getAction() : ACTION_START;

        if (ACTION_STOP.equals(action)) {
            stopSelf();
            return START_NOT_STICKY;
        }

        boolean enabled = prefs.getBoolean("enabled", false);
        String base = prefs.getString("base_url", "");
        String token = prefs.getString("token", "");
        if (!enabled || base.isEmpty() || token.isEmpty()) {
            stopSelf();
            return START_NOT_STICKY;
        }

        if (ACTION_RESTART.equals(action)) {
            stopWorker();
        } else if (running) {
            // Already connected or connecting; a repeated START is harmless.
            return START_STICKY;
        }

        startForegroundOnce();
        acquireLocks();
        spawnWorker();
        return START_STICKY;
    }

    private void startForegroundOnce() {
        if (foregroundStarted) return;
        createChannels();
        Notification notification = buildStatusNotification("正在连接电脑…", "connecting");
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(FOREGROUND_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(FOREGROUND_ID, notification);
        }
        foregroundStarted = true;
    }

    private void spawnWorker() {
        final long generation = ++loopGeneration;
        running = true;
        worker = new Thread(() -> runLoop(generation), "beacon-sse-" + generation);
        worker.setDaemon(true);
        worker.start();
    }

    private boolean active(long generation) {
        return running && generation == loopGeneration;
    }

    private void stopWorker() {
        running = false;
        loopGeneration++;
        HttpURLConnection connection = activeConnection;
        if (connection != null) {
            try {
                connection.disconnect();
            } catch (Exception ignored) {
                // Best effort; the read loop will also notice the generation change.
            }
        }
        Thread thread = worker;
        if (thread != null) thread.interrupt();
    }

    @Override
    public void onDestroy() {
        stopWorker();
        releaseLocks();
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (Exception ignored) {
            // Older or already stopped states are fine.
        }
        foregroundStarted = false;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void createChannels() {
        if (notificationManager == null) return;

        NotificationChannel alerts = new NotificationChannel(
                CHANNEL_ALERTS, "智能体提醒", NotificationManager.IMPORTANCE_HIGH);
        alerts.setDescription("任务完成、出错或需要你确认时提醒");
        alerts.enableVibration(true);
        alerts.setVibrationPattern(new long[]{0, 220, 120, 220});
        alerts.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        alerts.setShowBadge(true);
        notificationManager.createNotificationChannel(alerts);

        NotificationChannel status = new NotificationChannel(
                CHANNEL_STATUS, "后台连接状态", NotificationManager.IMPORTANCE_LOW);
        status.setDescription("保持与电脑的局域网连接");
        status.setShowBadge(false);
        status.setSound(null, null);
        status.enableVibration(false);
        notificationManager.createNotificationChannel(status);
    }

    private void acquireLocks() {
        try {
            if (wakeLock == null || !wakeLock.isHeld()) {
                PowerManager power = (PowerManager) getSystemService(POWER_SERVICE);
                wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "AgentBeacon:stream");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire();
            }
        } catch (Exception error) {
            Log.w(TAG, "wake lock unavailable", error);
        }
        try {
            if (wifiLock == null || !wifiLock.isHeld()) {
                WifiManager wifi = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
                wifiLock = wifi.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "AgentBeacon:wifi");
                wifiLock.setReferenceCounted(false);
                wifiLock.acquire();
            }
        } catch (Exception error) {
            Log.w(TAG, "wifi lock unavailable", error);
        }
    }

    private void releaseLocks() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Exception ignored) {
            // Nothing else to do.
        }
        try {
            if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        } catch (Exception ignored) {
            // Nothing else to do.
        }
    }

    private Notification buildStatusNotification(String detail, String state) {
        Intent open = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent content = PendingIntent.getActivity(this, 1, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification.Builder builder = new Notification.Builder(this, CHANNEL_STATUS)
                .setSmallIcon(R.drawable.ic_stat_beacon)
                .setContentTitle("connected".equals(state) ? "Agent Beacon 正在监听" : "Agent Beacon")
                .setContentText(detail)
                .setStyle(new Notification.BigTextStyle().bigText(detail))
                .setContentIntent(content)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setCategory(Notification.CATEGORY_SERVICE)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setColor(0xFF67E8F9)
                .setColorized(false);
        if (Build.VERSION.SDK_INT >= 31) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }
        return builder.build();
    }

    private void setState(String state, String detail) {
        prefs.edit()
                .putString("service_state", state)
                .putString("service_detail", detail)
                .apply();
        try {
            notificationManager.notify(FOREGROUND_ID, buildStatusNotification(detail, state));
        } catch (Exception error) {
            Log.w(TAG, "cannot update status notification", error);
        }
        Intent broadcast = new Intent(ACTION_STATUS).setPackage(getPackageName());
        broadcast.putExtra(EXTRA_STATE, state);
        broadcast.putExtra(EXTRA_DETAIL, detail);
        sendBroadcast(broadcast);
    }

    private void runLoop(long generation) {
        int backoff = 2_000;
        while (active(generation)) {
            String base = prefs.getString("base_url", "");
            String token = prefs.getString("token", "");
            if (base.isEmpty() || token.isEmpty()) {
                setState("error", "配对信息不完整，请重新配对。");
                if (!sleep(generation, 30_000)) break;
                continue;
            }

            HttpURLConnection connection = null;
            try {
                URL url = new URL(base + "/api/events");
                connection = (HttpURLConnection) url.openConnection();
                connection.setConnectTimeout(8_000);
                connection.setReadTimeout(45_000);
                connection.setRequestMethod("GET");
                connection.setRequestProperty("Authorization", "Bearer " + token);
                connection.setRequestProperty("Accept", "text/event-stream");
                connection.setRequestProperty("Cache-Control", "no-cache");
                connection.setRequestProperty("Accept-Encoding", "identity");
                connection.setUseCaches(false);
                activeConnection = connection;

                setState("connecting", "正在连接 " + hostOf(base) + "…");
                int code = connection.getResponseCode();
                if (!active(generation)) break;

                if (code == 401) {
                    setState("error", "配对已失效，请在 App 中重新配对。");
                    backoff = 30_000;
                    throw new IOException("HTTP 401");
                }
                if (code != 200) {
                    setState("disconnected", "电脑返回 HTTP " + code + "，稍后重试。");
                    throw new IOException("HTTP " + code);
                }

                setState("connected", "已连接 " + hostOf(base) + " · 正在监听智能体");
                backoff = 2_000;
                readStream(generation, new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8));
                if (active(generation)) {
                    setState("connecting", "连接已断开，正在重连…");
                }
            } catch (Exception error) {
                if (active(generation) && !"error".equals(prefs.getString("service_state", ""))) {
                    setState("disconnected", "暂时连不上电脑，稍后重试…");
                }
            } finally {
                synchronized (this) {
                    if (activeConnection == connection) activeConnection = null;
                }
                if (connection != null) connection.disconnect();
            }

            if (!sleep(generation, backoff)) break;
            backoff = Math.min(backoff * 2, 30_000);
        }
    }

    private boolean sleep(long generation, long milliseconds) {
        try {
            Thread.sleep(milliseconds);
            return active(generation);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            return false;
        }
    }

    private void readStream(long generation, Reader reader) throws IOException {
        BufferedReader bufferedReader = new BufferedReader(reader);
        String event = null;
        String id = null;
        StringBuilder data = null;

        while (active(generation)) {
            String line = bufferedReader.readLine();
            if (line == null) break;
            if (line.isEmpty()) {
                if (event != null) {
                    handleEvent(generation, event, data == null ? "" : data.toString(), id);
                }
                event = null;
                id = null;
                data = null;
                continue;
            }
            if (line.startsWith(":")) continue;

            int colon = line.indexOf(':');
            String field = colon < 0 ? line : line.substring(0, colon);
            String value = colon < 0 ? "" : line.substring(colon + 1);
            if (value.startsWith(" ")) value = value.substring(1);

            if ("event".equals(field)) {
                event = value;
            } else if ("data".equals(field)) {
                if (data == null) data = new StringBuilder();
                if (data.length() > 0) data.append('\n');
                data.append(value);
            } else if ("id".equals(field)) {
                id = value;
            }
        }
    }

    private void handleEvent(long generation, String event, String data, String id) {
        if (!"notify".equals(event)) return;
        try {
            JSONObject root = new JSONObject(data);
            JSONObject notification = root.optJSONObject("notification");
            if (notification == null) return;
            int notificationId = notification.optInt("id", 0);
            if (notificationId <= 0) return;

            if (!alertedIds.contains(notificationId)) {
                showAlert(notification, notificationId);
                alertedIds.add(notificationId);
                if (alertedIds.size() > 300) {
                    Iterator<Integer> iterator = alertedIds.iterator();
                    if (iterator.hasNext()) {
                        iterator.next();
                        iterator.remove();
                    }
                }
            }
            acknowledge(notificationId);
        } catch (Exception error) {
            Log.w(TAG, "bad notify frame", error);
        }
    }

    private void showAlert(JSONObject notification, int notificationId) {
        String level = notification.optString("level", "info");
        String title = notification.optString("title", "智能体提醒");
        String body = notification.optString("body", "");
        String agentName = notification.optString("agentName", "");

        int color;
        String category;
        if ("waiting".equals(level)) {
            color = 0xFFFBBF24;
            category = Notification.CATEGORY_REMINDER;
        } else if ("error".equals(level)) {
            color = 0xFFF87171;
            category = Notification.CATEGORY_ERROR;
        } else if ("done".equals(level)) {
            color = 0xFF34D399;
            category = Notification.CATEGORY_EVENT;
        } else {
            color = 0xFF60A5FA;
            category = Notification.CATEGORY_EVENT;
        }

        Intent open = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent content = PendingIntent.getActivity(this, ALERT_ID_BASE + notificationId, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent dismiss = new Intent(this, DismissReceiver.class)
                .setAction(DismissReceiver.ACTION_DISMISS)
                .putExtra(DismissReceiver.EXTRA_ALERT_ID, notificationId);
        PendingIntent dismissIntent = PendingIntent.getBroadcast(this, ALERT_ID_BASE + notificationId, dismiss,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        String text = body.isEmpty() ? (agentName.isEmpty() ? title : agentName) : body;
        String bigText = agentName.isEmpty()
                ? (body.isEmpty() ? title : body)
                : (body.isEmpty() ? agentName : agentName + "\n" + body);

        Notification.Builder builder = new Notification.Builder(this, CHANNEL_ALERTS)
                .setSmallIcon(R.drawable.ic_stat_beacon)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(bigText))
                .setContentIntent(content)
                .setAutoCancel(true)
                .setWhen(System.currentTimeMillis())
                .setShowWhen(true)
                .setCategory(category)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setPriority(Notification.PRIORITY_HIGH)
                .setColor(color)
                .setTicker(title)
                .setGroup("beacon_alerts")
                .addAction(new Notification.Action.Builder(
                        android.R.drawable.ic_menu_close_clear_cancel, "知道了", dismissIntent).build());

        try {
            notificationManager.notify(ALERT_ID_BASE + notificationId, builder.build());
        } catch (SecurityException error) {
            Log.w(TAG, "notification permission missing", error);
        }
    }

    private void acknowledge(int notificationId) {
        HttpURLConnection connection = null;
        try {
            String base = prefs.getString("base_url", "");
            String token = prefs.getString("token", "");
            URL url = new URL(base + "/api/ack");
            connection = (HttpURLConnection) url.openConnection();
            connection.setConnectTimeout(5_000);
            connection.setReadTimeout(5_000);
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setRequestProperty("Authorization", "Bearer " + token);
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            byte[] body = ("{\"id\":" + notificationId + "}").getBytes(StandardCharsets.UTF_8);
            try (OutputStream output = connection.getOutputStream()) {
                output.write(body);
            }
            int code = connection.getResponseCode();
            if (code != 200) {
                Log.w(TAG, "ack returned HTTP " + code);
            }
        } catch (Exception error) {
            Log.w(TAG, "ack failed", error);
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static String hostOf(String base) {
        try {
            URI uri = URI.create(base);
            String host = uri.getHost();
            int port = uri.getPort();
            return host == null ? base : host + (port > 0 ? ":" + port : "");
        } catch (Exception ignored) {
            return base;
        }
    }
}
