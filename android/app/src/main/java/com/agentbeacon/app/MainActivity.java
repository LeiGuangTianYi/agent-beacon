package com.agentbeacon.app;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.text.InputFilter;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InterfaceAddress;
import java.net.MalformedURLException;
import java.net.NetworkInterface;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Pairing UI and connection status for Agent Beacon. All traffic stays on the
 * local network: the phone talks directly to the PC server on port 8787.
 */
public class MainActivity extends Activity {

    private static final int REQUEST_NOTIFICATIONS = 1001;
    private static final int DISCOVERY_PORT = 8788;

    private static final int C_BG = 0xFF0B1220;
    private static final int C_SURFACE = 0xFF121B2E;
    private static final int C_SURFACE_2 = 0xFF18233B;
    private static final int C_BORDER = 0xFF24324F;
    private static final int C_TEXT = 0xFFF3F7FF;
    private static final int C_MUTED = 0xFF93A4C3;
    private static final int C_DIM = 0xFF6F819F;
    private static final int C_ACCENT = 0xFF67E8F9;
    private static final int C_BLUE = 0xFF60A5FA;
    private static final int C_GREEN = 0xFF34D399;
    private static final int C_AMBER = 0xFFFBBF24;
    private static final int C_RED = 0xFFF87171;

    private SharedPreferences prefs;
    private ExecutorService executor;
    private boolean busy;
    private boolean discovering;

    private EditText urlInput;
    private EditText codeInput;
    private Button pairButton;
    private Button discoverButton;
    private Button reconnectButton;
    private Button disconnectButton;
    private TextView changeComputer;
    private LinearLayout pairCard;
    private LinearLayout controlsRow;
    private TextView statusTitle;
    private TextView statusDetail;
    private TextView serverText;
    private View statusDot;
    private TextView notificationStatus;
    private TextView batteryStatus;

    private final BroadcastReceiver statusReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (!BeaconService.ACTION_STATUS.equals(intent.getAction())) return;
            if (!prefs.getBoolean("paired", false) || !prefs.getBoolean("enabled", false)) return;
            String state = intent.getStringExtra(BeaconService.EXTRA_STATE);
            String detail = intent.getStringExtra(BeaconService.EXTRA_DETAIL);
            if (state != null) applyStatus(state, detail == null ? "" : detail);
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences(BeaconService.PREFS, MODE_PRIVATE);
        executor = Executors.newSingleThreadExecutor();

        setContentView(buildUi());
        bindActions();
        loadSavedAddress();
        updateUi();
        updateSystemSummaries();

        if (prefs.getBoolean("paired", false) && prefs.getBoolean("enabled", false)) {
            startBeacon(false);
        }
    }

    @Override
    protected void onStart() {
        super.onStart();
        IntentFilter filter = new IntentFilter(BeaconService.ACTION_STATUS);
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(statusReceiver, filter, RECEIVER_NOT_EXPORTED);
        } else {
            registerReceiver(statusReceiver, filter);
        }
    }

    @Override
    protected void onStop() {
        try {
            unregisterReceiver(statusReceiver);
        } catch (Exception ignored) {
            // Not registered on some lifecycle paths.
        }
        super.onStop();
    }

    @Override
    protected void onResume() {
        super.onResume();
        updateUi();
        updateSystemSummaries();
    }

    @Override
    protected void onDestroy() {
        executor.shutdownNow();
        super.onDestroy();
    }

    // ---------------------------------------------------------------------
    // UI construction
    // ---------------------------------------------------------------------

    private View buildUi() {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(C_BG);
        scroll.setClipToPadding(false);

        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(20), dp(26), dp(20), dp(32));
        scroll.addView(content, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        content.addView(buildHeader());

        LinearLayout statusCard = makeCard();
        addWithTop(content, statusCard, 24);

        TextView stateLabel = textView("连接状态", 11, C_ACCENT, true);
        stateLabel.setLetterSpacing(0.12f);
        statusCard.addView(stateLabel);

        LinearLayout stateRow = new LinearLayout(this);
        stateRow.setOrientation(LinearLayout.HORIZONTAL);
        stateRow.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams stateRowParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        stateRowParams.topMargin = dp(10);
        statusCard.addView(stateRow, stateRowParams);

        statusDot = new View(this);
        statusDot.setBackground(circle(C_DIM));
        stateRow.addView(statusDot, new LinearLayout.LayoutParams(dp(10), dp(10)));

        statusTitle = textView("未连接", 19, C_TEXT, true);
        LinearLayout.LayoutParams statusTitleParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        statusTitleParams.leftMargin = dp(10);
        stateRow.addView(statusTitle, statusTitleParams);

        statusDetail = textView("输入电脑地址和配对码即可开始。", 13, C_MUTED, false);
        statusDetail.setLineSpacing(dp(3), 1f);
        addWithTop(statusCard, statusDetail, 8);

        serverText = textView("尚未配对", 12, C_DIM, false);
        serverText.setLineSpacing(dp(2), 1f);
        addWithTop(statusCard, serverText, 8);

        controlsRow = new LinearLayout(this);
        controlsRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams controlsParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        controlsParams.topMargin = dp(16);
        statusCard.addView(controlsRow, controlsParams);

        reconnectButton = button("重新连接", true);
        LinearLayout.LayoutParams reconnectParams = new LinearLayout.LayoutParams(0, dp(48), 1f);
        controlsRow.addView(reconnectButton, reconnectParams);

        disconnectButton = button("断开", false);
        LinearLayout.LayoutParams disconnectParams = new LinearLayout.LayoutParams(0, dp(48), 1f);
        disconnectParams.setMarginStart(dp(10));
        controlsRow.addView(disconnectButton, disconnectParams);

        changeComputer = textView("更换电脑", 13, C_ACCENT, true);
        changeComputer.setGravity(Gravity.END);
        changeComputer.setPadding(dp(8), dp(12), dp(8), dp(4));
        changeComputer.setClickable(true);
        changeComputer.setFocusable(true);
        LinearLayout.LayoutParams changeParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        changeParams.topMargin = dp(4);
        statusCard.addView(changeComputer, changeParams);

        pairCard = makeCard();
        addWithTop(content, pairCard, 16);

        pairCard.addView(textView("连接电脑", 18, C_TEXT, true));

        TextView instructions = textView(
                "在电脑上打开控制台，把页面上的地址和 6 位配对码填到下面。\n"
                        + "电脑和手机需要能够互相访问，无需账号，也无需云端中转。",
                13, C_MUTED, false);
        instructions.setLineSpacing(dp(4), 1f);
        addWithTop(pairCard, instructions, 8);

        discoverButton = button("发现电脑", false);
        LinearLayout.LayoutParams discoverButtonParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(46));
        discoverButtonParams.topMargin = dp(14);
        pairCard.addView(discoverButton, discoverButtonParams);

        TextView addressLabel = textView("电脑地址", 12, C_MUTED, true);
        addWithTop(pairCard, addressLabel, 18);

        urlInput = editText("http://192.168.x.x:8787", InputType.TYPE_CLASS_TEXT
                | InputType.TYPE_TEXT_VARIATION_URI);
        addWithTop(pairCard, urlInput, 6);

        TextView codeLabel = textView("6 位配对码", 12, C_MUTED, true);
        addWithTop(pairCard, codeLabel, 14);

        codeInput = editText("例如 123456", InputType.TYPE_CLASS_NUMBER);
        codeInput.setFilters(new InputFilter[]{new InputFilter.LengthFilter(6)});
        addWithTop(pairCard, codeInput, 6);

        pairButton = button("配对并连接", true);
        LinearLayout.LayoutParams pairButtonParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(50));
        pairButtonParams.topMargin = dp(18);
        pairCard.addView(pairButton, pairButtonParams);

        TextView pairNote = textView("配对码 10 分钟内有效。配对成功后，提醒会直接通过局域网送到这台手机。",
                12, C_DIM, false);
        pairNote.setLineSpacing(dp(3), 1f);
        addWithTop(pairCard, pairNote, 10);

        LinearLayout reliabilityCard = makeCard();
        addWithTop(content, reliabilityCard, 16);

        reliabilityCard.addView(textView("保持提醒可靠", 18, C_TEXT, true));
        TextView reliabilityHint = textView(
                "Android 可能会在休眠时限制后台网络。允许通知、关闭电池优化，能让连接保持在线。",
                13, C_MUTED, false);
        reliabilityHint.setLineSpacing(dp(3), 1f);
        addWithTop(reliabilityCard, reliabilityHint, 8);

        notificationStatus = textView("", 13, C_GREEN, true);
        notificationStatus.setLineSpacing(dp(3), 1f);
        addWithTop(reliabilityCard, notificationStatus, 14);

        Button notificationButton = button("打开通知设置", false);
        LinearLayout.LayoutParams notificationButtonParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(46));
        notificationButtonParams.topMargin = dp(8);
        reliabilityCard.addView(notificationButton, notificationButtonParams);
        notificationButton.setOnClickListener(v -> openNotificationSettings());

        batteryStatus = textView("", 13, C_GREEN, true);
        batteryStatus.setLineSpacing(dp(3), 1f);
        addWithTop(reliabilityCard, batteryStatus, 16);

        Button batteryButton = button("后台保活设置", false);
        LinearLayout.LayoutParams batteryButtonParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(46));
        batteryButtonParams.topMargin = dp(8);
        reliabilityCard.addView(batteryButton, batteryButtonParams);
        batteryButton.setOnClickListener(v -> openBatterySettings());

        TextView finalHint = textView("OPPO / 一加（ColorOS）：设置 → 应用 → Agent Beacon → 耗电管理，选“完全允许后台行为”，并允许自启动。\n其他手机：允许自启动，并把本应用从电池优化中排除。",
                12, C_DIM, false);
        finalHint.setLineSpacing(dp(3), 1f);
        addWithTop(reliabilityCard, finalHint, 12);

        TextView footer = textView("局域网直连 · 数据不离开本地网络", 11, C_DIM, false);
        footer.setGravity(Gravity.CENTER);
        addWithTop(content, footer, 22);

        return scroll;
    }

    private View buildHeader() {
        LinearLayout header = new LinearLayout(this);
        header.setOrientation(LinearLayout.HORIZONTAL);
        header.setGravity(Gravity.CENTER_VERTICAL);

        FrameLayout logoBox = new FrameLayout(this);
        GradientDrawable logoBackground = new GradientDrawable(
                GradientDrawable.Orientation.TL_BR, new int[]{0xFF0EA5C6, 0xFF3B82F6});
        logoBackground.setCornerRadius(dp(19));
        logoBox.setBackground(logoBackground);

        ImageView mark = new ImageView(this);
        mark.setImageResource(R.drawable.ic_brand);
        mark.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        FrameLayout.LayoutParams markParams = new FrameLayout.LayoutParams(dp(36), dp(36), Gravity.CENTER);
        logoBox.addView(mark, markParams);
        header.addView(logoBox, new LinearLayout.LayoutParams(dp(60), dp(60)));

        LinearLayout titles = new LinearLayout(this);
        titles.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams titlesParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        titlesParams.leftMargin = dp(14);
        header.addView(titles, titlesParams);

        TextView title = textView("Agent Beacon", 27, C_TEXT, true);
        title.setLetterSpacing(-0.01f);
        titles.addView(title, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        TextView subtitle = textView("局域网智能体提醒", 13, C_MUTED, false);
        LinearLayout.LayoutParams subtitleParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        subtitleParams.topMargin = dp(2);
        titles.addView(subtitle, subtitleParams);

        return header;
    }

    private LinearLayout makeCard() {
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setPadding(dp(18), dp(18), dp(18), dp(18));
        card.setBackground(rounded(C_SURFACE, 20, C_BORDER, 1));
        return card;
    }

    private Button button(String label, boolean primary) {
        Button button = new Button(this);
        button.setText(label);
        button.setAllCaps(false);
        button.setTextSize(15);
        button.setTypeface(Typeface.DEFAULT_BOLD);
        button.setGravity(Gravity.CENTER);
        button.setPadding(dp(12), 0, dp(12), 0);
        button.setMinHeight(0);
        button.setMinWidth(0);
        button.setStateListAnimator(null);

        GradientDrawable background;
        int textColor;
        if (primary) {
            background = new GradientDrawable(
                    GradientDrawable.Orientation.LEFT_RIGHT, new int[]{C_ACCENT, C_BLUE});
            background.setCornerRadius(dp(16));
            textColor = 0xFF07111F;
        } else {
            background = rounded(C_SURFACE_2, 16, C_BORDER, 1);
            textColor = C_TEXT;
        }
        button.setBackground(new RippleDrawable(
                ColorStateList.valueOf(0x33FFFFFF), background, null));
        button.setTextColor(textColor);
        return button;
    }

    private EditText editText(String hint, int inputType) {
        EditText edit = new EditText(this);
        edit.setHint(hint);
        edit.setHintTextColor(C_DIM);
        edit.setTextColor(C_TEXT);
        edit.setTextSize(15);
        edit.setSingleLine(true);
        edit.setInputType(inputType);
        edit.setBackground(rounded(0xFF0D1628, 14, C_BORDER, 1));
        edit.setPadding(dp(14), dp(14), dp(14), dp(14));
        edit.setSelectAllOnFocus(false);
        return edit;
    }

    private TextView textView(String text, float size, int color, boolean bold) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(size);
        view.setTextColor(color);
        if (bold) view.setTypeface(Typeface.DEFAULT_BOLD);
        return view;
    }

    private void addWithTop(LinearLayout parent, View child, int topDp) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.topMargin = dp(topDp);
        parent.addView(child, params);
    }

    private GradientDrawable rounded(int fill, int radiusDp, int strokeColor, int strokeDp) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(fill);
        drawable.setCornerRadius(dp(radiusDp));
        if (strokeColor != 0 && strokeDp > 0) drawable.setStroke(dp(strokeDp), strokeColor);
        return drawable;
    }

    private GradientDrawable circle(int color) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setShape(GradientDrawable.OVAL);
        drawable.setColor(color);
        return drawable;
    }

    private int dp(float value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    // ---------------------------------------------------------------------
    // UI state and actions
    // ---------------------------------------------------------------------

    private void bindActions() {
        pairButton.setOnClickListener(v -> attemptPair());
        discoverButton.setOnClickListener(v -> discoverComputer());

        reconnectButton.setOnClickListener(v -> {
            prefs.edit()
                    .putBoolean("enabled", true)
                    .putString("service_state", "connecting")
                    .putString("service_detail", "正在连接电脑…")
                    .apply();
            applyStatus("connecting", "正在连接电脑…");
            updateUi();
            startBeacon(true);
        });

        disconnectButton.setOnClickListener(v -> {
            prefs.edit()
                    .putBoolean("enabled", false)
                    .putString("service_state", "stopped")
                    .putString("service_detail", "连接已暂停。")
                    .apply();
            stopService(new Intent(this, BeaconService.class).setAction(BeaconService.ACTION_STOP));
            updateUi();
            toast("已断开局域网连接");
        });

        changeComputer.setOnClickListener(v -> confirmChangeComputer());
    }

    private void attemptPair() {
        if (busy) return;

        String base;
        try {
            base = normalizeBaseUrl(urlInput.getText().toString());
        } catch (IllegalArgumentException error) {
            toast(error.getMessage());
            return;
        }

        String code = codeInput.getText().toString().trim();
        if (!code.matches("\\d{6}")) {
            toast("请输入电脑上显示的 6 位配对码");
            return;
        }
        urlInput.setText(base);
        hideKeyboard();
        setBusy(true);

        final String finalBase = base;
        final String finalCode = code;
        executor.execute(() -> {
            try {
                JSONObject result = pair(finalBase, finalCode);
                String token = result.optString("token", "");
                if (token.isEmpty()) throw new IOException("电脑没有返回配对令牌");
                String deviceId = result.optString("deviceId", "");
                String serverName = result.optString("serverName", "");

                prefs.edit()
                        .putString("base_url", finalBase)
                        .putString("token", token)
                        .putString("device_id", deviceId)
                        .putString("server_name", serverName)
                        .putBoolean("paired", true)
                        .putBoolean("enabled", true)
                        .putString("service_state", "connecting")
                        .putString("service_detail", "正在连接电脑…")
                        .apply();

                runOnUiThread(() -> {
                    if (isFinishing() || isDestroyed()) return;
                    setBusy(false);
                    codeInput.setText("");
                    updateUi();
                    updateSystemSummaries();
                    startBeacon(true);
                    requestNotificationPermissionIfNeeded();
                    toast("配对成功，正在连接");
                });
            } catch (Exception error) {
                runOnUiThread(() -> {
                    if (isFinishing() || isDestroyed()) return;
                    setBusy(false);
                    toast(error.getMessage() == null ? "配对失败，请检查地址和网络" : error.getMessage());
                });
            }
        });
    }

    private void discoverComputer() {
        if (busy || discovering) return;
        hideKeyboard();
        discovering = true;
        pairButton.setEnabled(false);
        pairButton.setAlpha(0.6f);
        discoverButton.setEnabled(false);
        discoverButton.setAlpha(0.6f);
        discoverButton.setText("正在查找同一局域网的电脑…");

        executor.execute(() -> {
            String found = null;
            String failure = null;
            try {
                found = discoverServerBase();
            } catch (Exception error) {
                failure = error.getMessage();
            }
            final String base = found;
            final String errorText = failure;
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) return;
                discovering = false;
                pairButton.setEnabled(!busy);
                pairButton.setAlpha(busy ? 0.6f : 1f);
                discoverButton.setEnabled(true);
                discoverButton.setAlpha(1f);
                discoverButton.setText("发现电脑");
                if (base != null) {
                    urlInput.setText(base);
                    urlInput.setSelection(urlInput.getText().length());
                    toast("已找到电脑：" + base + "，请填写 6 位配对码");
                } else {
                    String extra = errorText == null || errorText.isEmpty() ? "" : "（" + errorText + "）";
                    toast("没有发现电脑。请确认手机和电脑连接同一局域网，或手动填写电脑地址" + extra);
                }
            });
        });
    }

    /**
     * Broadcast a discovery probe on the local network, then return the first
     * advertised address that answers /api/health (UDP reply addresses may
     * include VPN or virtual adapters, so reachability is checked explicitly).
     */
    private static String discoverServerBase() throws Exception {
        byte[] probe = "{\"type\":\"agent-beacon-discover\",\"v\":1}"
                .getBytes(StandardCharsets.UTF_8);
        Set<InetAddress> targets = new HashSet<>();
        targets.add(InetAddress.getByName("255.255.255.255"));
        Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
        if (interfaces != null) {
            for (NetworkInterface nif : Collections.list(interfaces)) {
                if (!nif.isUp() || nif.isLoopback()) continue;
                for (InterfaceAddress address : nif.getInterfaceAddresses()) {
                    InetAddress broadcast = address.getBroadcast();
                    if (broadcast != null) targets.add(broadcast);

                    // Some routers drop broadcast/multicast between Wi-Fi clients.
                    // As a fallback, probe every host in the phone's own /24 subnet
                    // directly. This only helps when the PC is in that same subnet.
                    InetAddress local = address.getAddress();
                    if (local == null || local.getAddress().length != 4) continue;
                    if (address.getNetworkPrefixLength() < 24) continue;
                    byte[] ip = local.getAddress();
                    for (int host = 1; host <= 254; host++) {
                        if (host == (ip[3] & 0xff)) continue;
                        byte[] targetIp = {ip[0], ip[1], ip[2], (byte) host};
                        targets.add(InetAddress.getByAddress(targetIp));
                    }
                }
            }
        }

        List<String> candidates = new ArrayList<>();
        Set<String> tested = new HashSet<>();
        try (DatagramSocket socket = new DatagramSocket()) {
            socket.setBroadcast(true);
            for (InetAddress target : targets) {
                try {
                    socket.send(new DatagramPacket(probe, probe.length, target, DISCOVERY_PORT));
                } catch (IOException ignored) {
                    // One adapter may not support broadcast; try the others.
                }
            }
            long deadline = System.currentTimeMillis() + 2600;
            byte[] buffer = new byte[4096];
            while (System.currentTimeMillis() < deadline) {
                long remaining = deadline - System.currentTimeMillis();
                socket.setSoTimeout((int) Math.max(100, Math.min(700, remaining)));
                DatagramPacket packet = new DatagramPacket(buffer, buffer.length);
                try {
                    socket.receive(packet);
                } catch (SocketTimeoutException timeout) {
                    continue;
                }
                String text = new String(packet.getData(), packet.getOffset(), packet.getLength(),
                        StandardCharsets.UTF_8);
                JSONObject reply;
                try {
                    reply = new JSONObject(text);
                } catch (Exception ignored) {
                    continue;
                }
                if (!"agent-beacon-server".equals(reply.optString("type"))) continue;
                int port = reply.optInt("port", 8787);
                candidates.clear();
                JSONArray addresses = reply.optJSONArray("addresses");
                if (addresses != null) {
                    for (int i = 0; i < addresses.length(); i++) {
                        String ip = addresses.optString(i, "");
                        if (!ip.isEmpty() && !ip.contains(":")) {
                            candidates.add("http://" + ip + ":" + port);
                        }
                    }
                }
                if (packet.getAddress() != null) {
                    String ip = packet.getAddress().getHostAddress();
                    if (ip != null && !ip.isEmpty() && !ip.contains(":")) {
                        candidates.add("http://" + ip + ":" + port);
                    }
                }
                for (String candidate : candidates) {
                    if (!tested.add(candidate)) continue;
                    if (isHealthy(candidate)) return candidate;
                }
            }
        }
        return null;
    }

    private static boolean isHealthy(String base) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(base + "/api/health").openConnection();
            connection.setConnectTimeout(1200);
            connection.setReadTimeout(1200);
            connection.setRequestMethod("GET");
            return connection.getResponseCode() == 200;
        } catch (Exception error) {
            return false;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private void setBusy(boolean value) {
        busy = value;
        pairButton.setEnabled(!value);
        pairButton.setAlpha(value ? 0.6f : 1f);
        pairButton.setText(value ? "正在配对…" : "配对并连接");
    }

    private void loadSavedAddress() {
        String saved = prefs.getString("base_url", "");
        if (!saved.isEmpty()) urlInput.setText(saved);
    }

    private void updateUi() {
        boolean paired = prefs.getBoolean("paired", false);
        boolean enabled = prefs.getBoolean("enabled", false);
        String base = prefs.getString("base_url", "");
        String serverName = prefs.getString("server_name", "");

        pairCard.setVisibility(paired ? View.GONE : View.VISIBLE);
        controlsRow.setVisibility(paired ? View.VISIBLE : View.GONE);
        changeComputer.setVisibility(paired ? View.VISIBLE : View.GONE);

        if (paired) {
            String serverTextValue = "服务端：" + base;
            if (!serverName.isEmpty()) serverTextValue += "  ·  " + serverName;
            serverText.setText(serverTextValue);
            if (enabled) {
                String state = prefs.getString("service_state", "connecting");
                String detail = prefs.getString("service_detail", "正在启动后台服务…");
                applyStatus(state, detail);
            } else {
                applyStatus("stopped", "连接已暂停。点“重新连接”继续接收提醒。");
            }
            disconnectButton.setVisibility(enabled ? View.VISIBLE : View.GONE);
        } else {
            serverText.setText("尚未配对");
            applyStatus("unpaired", "输入电脑地址和配对码即可开始。");
        }
    }

    private void applyStatus(String state, String detail) {
        int color;
        String title;
        switch (state) {
            case "connected":
                color = C_GREEN;
                title = "已连接";
                break;
            case "connecting":
                color = C_ACCENT;
                title = "正在连接…";
                break;
            case "disconnected":
                color = C_AMBER;
                title = "等待重连";
                break;
            case "error":
                color = C_RED;
                title = "需要处理";
                break;
            case "stopped":
                color = C_MUTED;
                title = "已暂停";
                break;
            case "unpaired":
                color = C_DIM;
                title = "未连接";
                break;
            default:
                color = C_AMBER;
                title = "等待重连";
                break;
        }
        statusDot.setBackground(circle(color));
        statusTitle.setText(title);
        statusDetail.setText(detail == null || detail.isEmpty() ? " " : detail);
    }

    private void updateSystemSummaries() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        boolean notificationsAllowed = manager == null || manager.areNotificationsEnabled();
        if (notificationsAllowed) {
            notificationStatus.setText("通知已开启，高优先级提醒会直接弹出。");
            notificationStatus.setTextColor(C_GREEN);
        } else {
            notificationStatus.setText("通知未开启，手机不会显示提醒。请点下方按钮授权。");
            notificationStatus.setTextColor(C_RED);
        }

        PowerManager power = getSystemService(PowerManager.class);
        boolean ignoringBattery = power != null && power.isIgnoringBatteryOptimizations(getPackageName());
        if (ignoringBattery) {
            batteryStatus.setText("已忽略电池优化，后台连接会更稳定。");
            batteryStatus.setTextColor(C_GREEN);
        } else {
            batteryStatus.setText("建议关闭电池优化，防止系统休眠时断开连接。");
            batteryStatus.setTextColor(C_AMBER);
        }
    }

    private void confirmChangeComputer() {
        new AlertDialog.Builder(this)
                .setTitle("更换电脑")
                .setMessage("这会清除当前配对信息，并断开与这台电脑的连接。")
                .setNegativeButton("取消", null)
                .setPositiveButton("继续", (dialog, which) -> {
                    stopService(new Intent(this, BeaconService.class));
                    prefs.edit()
                            .remove("token")
                            .remove("device_id")
                            .remove("server_name")
                            .remove("service_state")
                            .remove("service_detail")
                            .putBoolean("paired", false)
                            .putBoolean("enabled", false)
                            .apply();
                    updateUi();
                    updateSystemSummaries();
                })
                .show();
    }

    private void startBeacon(boolean restart) {
        Intent service = new Intent(this, BeaconService.class)
                .setAction(restart ? BeaconService.ACTION_RESTART : BeaconService.ACTION_START);
        try {
            startForegroundService(service);
        } catch (Exception error) {
            toast("无法启动后台服务：" + (error.getMessage() == null ? "系统限制" : error.getMessage()));
        }
    }

    private void openNotificationSettings() {
        Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
        try {
            startActivity(intent);
        } catch (Exception error) {
            try {
                startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:" + getPackageName())));
            } catch (Exception ignored) {
                toast("无法打开系统通知设置");
            }
        }
    }

    private void openBatterySettings() {
        Intent request = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:" + getPackageName()));
        try {
            startActivity(request);
        } catch (Exception error) {
            try {
                startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            } catch (Exception ignored) {
                toast("无法打开电池优化设置，请在系统设置中手动调整");
            }
        }
    }

    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQUEST_NOTIFICATIONS);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQUEST_NOTIFICATIONS) {
            updateSystemSummaries();
            if (grantResults.length > 0 && grantResults[0] != PackageManager.PERMISSION_GRANTED) {
                toast("未允许通知，手机不会弹出提醒。可稍后在设置里开启");
            }
        }
    }

    private void hideKeyboard() {
        View focused = getCurrentFocus();
        if (focused == null) return;
        InputMethodManager manager = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
        if (manager != null) manager.hideSoftInputFromWindow(focused.getWindowToken(), 0);
        focused.clearFocus();
    }

    // ---------------------------------------------------------------------
    // Network
    // ---------------------------------------------------------------------

    private static String normalizeBaseUrl(String raw) {
        String value = raw == null ? "" : raw.trim();
        if (value.isEmpty()) throw new IllegalArgumentException("请填写电脑地址");
        if (!value.matches("(?i)^https?://.*")) value = "http://" + value;
        while (value.endsWith("/")) value = value.substring(0, value.length() - 1);
        try {
            URL url = new URL(value);
            String protocol = url.getProtocol().toLowerCase(Locale.ROOT);
            if (!protocol.equals("http") && !protocol.equals("https")) {
                throw new IllegalArgumentException("地址必须以 http:// 或 https:// 开头");
            }
            String host = url.getHost();
            if (host == null || host.isEmpty()) throw new IllegalArgumentException("电脑地址格式不正确");
            int port = url.getPort();
            return protocol + "://" + host + (port > 0 ? ":" + port : "");
        } catch (MalformedURLException error) {
            throw new IllegalArgumentException("电脑地址格式不正确");
        }
    }

    private static JSONObject pair(String base, String code) throws Exception {
        HttpURLConnection connection = null;
        try {
            URL url = new URL(base + "/api/pair");
            connection = (HttpURLConnection) url.openConnection();
            connection.setConnectTimeout(8_000);
            connection.setReadTimeout(8_000);
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");

            JSONObject payload = new JSONObject();
            payload.put("code", code);
            payload.put("deviceName", Build.MANUFACTURER + " " + Build.MODEL);
            try (OutputStream output = connection.getOutputStream()) {
                output.write(payload.toString().getBytes(StandardCharsets.UTF_8));
            }

            int status = connection.getResponseCode();
            InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            String text = readAll(stream);
            if (status != 200) {
                String message = "配对失败（HTTP " + status + "）";
                try {
                    JSONObject error = new JSONObject(text);
                    String errorCode = error.optString("error", "");
                    if ("invalid_code".equals(errorCode)) {
                        message = "配对码不正确，请查看电脑上的最新配对码";
                    } else if ("too_many_attempts".equals(errorCode)) {
                        int retryAfter = error.optInt("retryAfter", 0);
                        message = "尝试次数过多，请" + (retryAfter > 0 ? " " + retryAfter + " 秒后" : "稍后") + "再试";
                    } else if (!errorCode.isEmpty()) {
                        message = "配对失败：" + errorCode;
                    }
                } catch (Exception ignored) {
                    // Keep the HTTP status message.
                }
                throw new IOException(message);
            }
            return new JSONObject(text);
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static String readAll(InputStream stream) throws IOException {
        if (stream == null) return "";
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        byte[] chunk = new byte[4096];
        int read;
        while ((read = stream.read(chunk)) != -1) buffer.write(chunk, 0, read);
        return buffer.toString(StandardCharsets.UTF_8.name());
    }

    private void toast(String message) {
        Toast.makeText(this, message, Toast.LENGTH_LONG).show();
    }
}
