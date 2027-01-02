package com.walton.allinoneerp;

import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.webkit.CookieManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import androidx.activity.result.ActivityResultLauncher;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.journeyapps.barcodescanner.ScanContract;
import com.journeyapps.barcodescanner.ScanOptions;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;

public class SetupActivity extends AppCompatActivity {

    public static final String PREFS = "walton_erp_prefs";
    public static final String KEY_URL = "portal_url";
    public static final String KEY_DEVICE = "device_name";
    public static final String CREDS_PREFS = "walton_erp_creds";
    public static final String KEY_CREDS_JSON = "creds_json";
    public static final String KEY_CREDS_EXPORTED_AT = "creds_exported_at";

    private EditText inputServerUrl;
    private EditText inputDeviceName;
    private Button btnScanSetupQr;
    private Button btnRequestAccess;
    private LinearLayout waitingBox;
    private TextView waitingCodeTxt;
    private ScrollView liveFeedScroll;
    private TextView liveFeedText;

    private final StringBuilder feedBuf = new StringBuilder();
    private final SimpleDateFormat timeFmt = new SimpleDateFormat("HH:mm:ss", Locale.US);
    private final Handler handler = new Handler(Looper.getMainLooper());
    private volatile String activeRequestId = "";
    private volatile String activeBaseUrl = "";
    private Runnable pollTask = null;

    private final ActivityResultLauncher<ScanOptions> qrLauncher = registerForActivityResult(
            new ScanContract(),
            result -> {
                if (result == null || result.getContents() == null || result.getContents().trim().isEmpty()) {
                    appendFeed("▸ Scanner closed — no QR read.");
                    return;
                }
                String rawQr = result.getContents().trim();
                handleCredentialsBundleIfPresent(rawQr);
                List<String> candidates = extractCandidateUrls(rawQr);
                if (candidates.isEmpty()) {
                    appendFeed("✕ Invalid QR — scan the Setup or Credentials QR in PC Settings.");
                    Toast.makeText(this, "Invalid QR — scan Setup QR or Full Credentials QR in PC Settings.", Toast.LENGTH_LONG).show();
                    return;
                }
                inputServerUrl.setText(candidates.get(0));
                appendFeed("✓ QR decoded (" + candidates.size() + " URL" + (candidates.size() == 1 ? "" : "s") + ")");
                sendAccessRequestWithCandidates(candidates);
            }
    );

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_setup);
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        WindowInsetsControllerCompat setupInsetsCtrl = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (setupInsetsCtrl != null) {
            setupInsetsCtrl.setAppearanceLightStatusBars(true);
            setupInsetsCtrl.setAppearanceLightNavigationBars(true);
        }
        View setupRoot = findViewById(android.R.id.content);
        ViewCompat.setOnApplyWindowInsetsListener(setupRoot, (v, windowInsets) -> {
            Insets sysBars = windowInsets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            Insets ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
            v.setPadding(sysBars.left, sysBars.top, sysBars.right, Math.max(sysBars.bottom, ime.bottom));
            return WindowInsetsCompat.CONSUMED;
        });

        TextView setupTitle = findViewById(R.id.setupTitle);
        setupTitle.setText(BuildConfig.TOP_TITLE);
        TextView versionLabel = findViewById(R.id.versionLabel);
        versionLabel.setText("v" + BuildConfig.VERSION_NAME + " · Scan Setup QR — connects automatically");

        inputServerUrl = findViewById(R.id.inputServerUrl);
        inputDeviceName = findViewById(R.id.inputDeviceName);
        btnScanSetupQr = findViewById(R.id.btnScanSetupQr);
        btnRequestAccess = findViewById(R.id.btnRequestAccess);
        waitingBox = findViewById(R.id.waitingBox);
        waitingCodeTxt = findViewById(R.id.waitingCodeTxt);
        liveFeedScroll = findViewById(R.id.liveFeedScroll);
        liveFeedText = findViewById(R.id.liveFeedText);
        btnScanSetupQr.setBackgroundTintList(ColorStateList.valueOf(Color.parseColor(BuildConfig.THEME_HEX)));

        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        String existingUrl = prefs.getString(KEY_URL, "");
        if (!existingUrl.isEmpty()) inputServerUrl.setText(existingUrl);
        String defaultName = Build.MANUFACTURER + " " + Build.MODEL;
        String existingName = prefs.getString(KEY_DEVICE, defaultName);
        inputDeviceName.setText(existingName);

        appendFeed("▸ Ready (" + BuildConfig.APP_TYPE.toUpperCase() + " v" + BuildConfig.VERSION_NAME + ")");

        btnScanSetupQr.setOnClickListener(v -> launchSetupQrScanner());
        btnRequestAccess.setOnClickListener(v -> sendAccessRequest());
        findViewById(R.id.btnCancelRequest).setOnClickListener(v -> cancelPolling());
        findViewById(R.id.btnCheckUpdateSetup).setOnClickListener(v -> UpdateChecker.checkForUpdate(this, false));
    }

    private void appendFeed(String msg) {
        final String line = "[" + timeFmt.format(new Date()) + "] " + msg;
        runOnUiThread(() -> {
            if (feedBuf.length() > 0) feedBuf.append("\n");
            feedBuf.append(line);
            liveFeedText.setText(feedBuf.toString());
            liveFeedScroll.post(() -> liveFeedScroll.fullScroll(View.FOCUS_DOWN));
        });
    }

    private void launchSetupQrScanner() {
        appendFeed("▸ Opening square QR scanner...");
        ScanOptions options = new ScanOptions();
        options.setCaptureActivity(SquareCaptureActivity.class);
        options.setPrompt("Align the Setup QR inside the square");
        options.setBeepEnabled(true);
        options.setOrientationLocked(true);
        options.setDesiredBarcodeFormats(ScanOptions.QR_CODE);
        qrLauncher.launch(options);
    }

    private String normalizeBaseUrl(String raw) {
        String s = raw == null ? "" : raw.trim();
        if (s.isEmpty()) return "";
        if (!s.startsWith("http://") && !s.startsWith("https://")) {
            s = s.matches(".*\\d+\\.\\d+\\.\\d+\\.\\d+.*") ? "http://" + s : "https://" + s;
        }
        int apiIdx = s.indexOf("/api/");
        if (apiIdx > 8) {
            s = s.substring(0, apiIdx);
        }
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    private void handleCredentialsBundleIfPresent(String raw) {
        if (raw == null || !raw.startsWith("{")) return;
        try {
            JSONObject obj = new JSONObject(raw);
            if (!"walton-erp-full-creds".equals(obj.optString("type", ""))) return;
            JSONObject creds = obj.optJSONObject("creds");
            if (creds == null) return;
            SharedPreferences cp = getSharedPreferences(CREDS_PREFS, MODE_PRIVATE);
            cp.edit()
                .putString(KEY_CREDS_JSON, creds.toString())
                .putString(KEY_CREDS_EXPORTED_AT, obj.optString("exportedAt", ""))
                .apply();
            List<String> saved = new ArrayList<>();
            if (creds.has("oracle")) saved.add("Oracle");
            if (creds.has("webs")) saved.add("WEBS/HRMS");
            if (creds.has("mail")) saved.add("Mail EWS");
            if (creds.has("vpn")) saved.add("VPN");
            if (creds.has("gemini")) saved.add("Gemini AI");
            String summary = saved.isEmpty() ? "none" : android.text.TextUtils.join(", ", saved);
            appendFeed("✓ Credentials imported (" + saved.size() + "): " + summary);
            Toast.makeText(this, "Credentials saved: " + summary, Toast.LENGTH_LONG).show();
        } catch (Exception e) {
            appendFeed("✕ Failed to parse credentials bundle.");
        }
    }

    private List<String> extractCandidateUrls(String raw) {
        LinkedHashSet<String> set = new LinkedHashSet<>();
        String trimmed = raw == null ? "" : raw.trim();
        if (trimmed.startsWith("{")) {
            try {
                JSONObject obj = new JSONObject(trimmed);
                String tun = normalizeBaseUrl(obj.optString("tunnelUrl", ""));
                if (tun.length() >= 10) set.add(tun);
                String primary = normalizeBaseUrl(obj.optString("url", ""));
                if (primary.length() >= 10) set.add(primary);
                JSONArray urlsArr = obj.optJSONArray("urls");
                if (urlsArr != null) {
                    for (int i = 0; i < urlsArr.length(); i++) {
                        String u = normalizeBaseUrl(urlsArr.optString(i, ""));
                        if (u.length() >= 10) set.add(u);
                    }
                }
                JSONArray arr = obj.optJSONArray("lanUrls");
                if (arr != null) {
                    for (int i = 0; i < arr.length(); i++) {
                        String u = normalizeBaseUrl(arr.optString(i, ""));
                        if (u.length() >= 10) set.add(u);
                    }
                }
            } catch (Exception ignored) {
            }
        } else {
            String u = normalizeBaseUrl(trimmed);
            if (u.length() >= 10 && (u.startsWith("http://") || u.startsWith("https://"))) {
                set.add(u);
            }
        }
        return new ArrayList<>(set);
    }

    private void sendAccessRequest() {
        final String baseUrl = normalizeBaseUrl(inputServerUrl.getText().toString());
        if (baseUrl.length() < 10) {
            appendFeed("✕ Enter a valid URL or tap Scan Setup QR.");
            Toast.makeText(this, "Enter a valid Portal URL or scan Setup QR", Toast.LENGTH_SHORT).show();
            return;
        }
        List<String> list = new ArrayList<>();
        list.add(baseUrl);
        sendAccessRequestWithCandidates(list);
    }

    private void sendAccessRequestWithCandidates(List<String> candidates) {
        final String deviceName = inputDeviceName.getText().toString().trim();
        btnScanSetupQr.setEnabled(false);
        btnRequestAccess.setEnabled(false);
        btnRequestAccess.setText("Connecting...");

        final int timeoutMs = candidates.size() > 1 ? 5000 : 10000;

        new Thread(() -> {
            String lastErr = "Could not reach server";
            String lastUrl = candidates.get(0);
            for (String baseUrl : candidates) {
                lastUrl = baseUrl;
                appendFeed("▸ Trying " + baseUrl + "...");
                HttpURLConnection conn = null;
                try {
                    conn = (HttpURLConnection) new URL(baseUrl + "/api/auth/device-request").openConnection();
                    conn.setRequestMethod("POST");
                    conn.setConnectTimeout(timeoutMs);
                    conn.setReadTimeout(timeoutMs);
                    conn.setDoOutput(true);
                    conn.setRequestProperty("Content-Type", "application/json");
                    JSONObject body = new JSONObject();
                    body.put("deviceName", deviceName.isEmpty() ? Build.MODEL : deviceName);
                    body.put("appType", BuildConfig.APP_TYPE);
                    try (OutputStream os = conn.getOutputStream()) {
                        os.write(body.toString().getBytes(StandardCharsets.UTF_8));
                    }
                    int code = conn.getResponseCode();
                    BufferedReader br = new BufferedReader(new InputStreamReader(code >= 200 && code < 300 ? conn.getInputStream() : conn.getErrorStream()));
                    StringBuilder sb = new StringBuilder();
                    String line;
                    while ((line = br.readLine()) != null) sb.append(line);
                    br.close();

                    JSONObject resp = new JSONObject(sb.toString());
                    if (code < 200 || code >= 300 || !resp.optBoolean("ok", false)) {
                        lastErr = resp.optString("error", "HTTP " + code);
                        appendFeed("✕ " + baseUrl + " returned " + lastErr);
                        continue;
                    }

                    activeBaseUrl = baseUrl;
                    activeRequestId = resp.getString("requestId");
                    final String status = resp.optString("status", "pending");
                    final String token = resp.optString("token", "");
                    final String verifyCode = resp.optString("code", "--- ---");
                    final String matchedUrl = baseUrl;
                    SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
                    prefs.edit().putString(KEY_URL, matchedUrl).putString(KEY_DEVICE, deviceName).apply();

                    if ("approved".equals(status)) {
                        appendFeed("✓ Connected & auto-approved by portal!");
                        appendFeed("▸ Saving session & opening " + BuildConfig.TOP_TITLE + "...");
                        runOnUiThread(() -> {
                            inputServerUrl.setText(matchedUrl);
                            handler.postDelayed(() -> onApproved(matchedUrl, token), 450);
                        });
                        return;
                    }

                    appendFeed("✓ Request accepted (Code: " + verifyCode + ")");
                    appendFeed("▸ Waiting for PC approval...");
                    runOnUiThread(() -> {
                        inputServerUrl.setText(matchedUrl);
                        waitingCodeTxt.setText("Code: " + verifyCode);
                        waitingBox.setVisibility(View.VISIBLE);
                        btnRequestAccess.setText("Waiting for PC approval...");
                        startPolling();
                    });
                    return;
                } catch (Exception e) {
                    lastErr = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
                    appendFeed("✕ Unreachable: " + lastErr);
                } finally {
                    if (conn != null) conn.disconnect();
                }
            }

            final String failMsg = "Connection failed (" + lastUrl + "): " + lastErr;
            appendFeed("✕ All URLs failed — check Wi-Fi & PC server.");
            runOnUiThread(() -> {
                btnScanSetupQr.setEnabled(true);
                btnRequestAccess.setEnabled(true);
                btnRequestAccess.setText("Connect to Portal");
                Toast.makeText(SetupActivity.this, failMsg, Toast.LENGTH_LONG).show();
            });
        }).start();
    }

    private void startPolling() {
        stopPollingOnly();
        pollTask = new Runnable() {
            @Override
            public void run() {
                final String reqId = activeRequestId;
                final String baseUrl = activeBaseUrl;
                if (reqId.isEmpty() || baseUrl.isEmpty()) return;
                new Thread(() -> {
                    HttpURLConnection conn = null;
                    try {
                        String u = baseUrl + "/api/auth/device-request/status?id=" + URLEncoder.encode(reqId, "UTF-8");
                        conn = (HttpURLConnection) new URL(u).openConnection();
                        conn.setConnectTimeout(8000);
                        conn.setReadTimeout(8000);
                        int code = conn.getResponseCode();
                        if (code == 404) {
                            appendFeed("✕ Request expired. Scan QR again.");
                            runOnUiThread(() -> {
                                cancelPolling();
                                Toast.makeText(SetupActivity.this, "Request expired. Please try again.", Toast.LENGTH_LONG).show();
                            });
                            return;
                        }
                        if (code >= 200 && code < 300) {
                            BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream()));
                            StringBuilder sb = new StringBuilder();
                            String line;
                            while ((line = br.readLine()) != null) sb.append(line);
                            br.close();
                            JSONObject d = new JSONObject(sb.toString());
                            String st = d.optString("status", "pending");
                            if ("approved".equals(st)) {
                                final String tok = d.optString("token", "");
                                appendFeed("✓ Approved! Opening " + BuildConfig.TOP_TITLE + "...");
                                runOnUiThread(() -> onApproved(baseUrl, tok));
                                return;
                            }
                            if ("denied".equals(st)) {
                                appendFeed("✕ Request denied on PC.");
                                runOnUiThread(() -> {
                                    cancelPolling();
                                    Toast.makeText(SetupActivity.this, "Access request was denied on PC.", Toast.LENGTH_LONG).show();
                                });
                                return;
                            }
                        }
                    } catch (Exception ignored) {
                    } finally {
                        if (conn != null) conn.disconnect();
                    }
                    handler.postDelayed(pollTask, 2200);
                }).start();
            }
        };
        handler.postDelayed(pollTask, 1800);
    }

    private void onApproved(String baseUrl, String token) {
        stopPollingOnly();
        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        if (!token.isEmpty()) {
            cm.setCookie(baseUrl, "ucp_session=" + token + "; Path=/; SameSite=Lax");
            cm.flush();
        }
        Intent i = new Intent(this, MainActivity.class);
        i.putExtra("launch_url", baseUrl + BuildConfig.START_PATH);
        i.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
        startActivity(i);
        finish();
    }

    private void stopPollingOnly() {
        if (pollTask != null) {
            handler.removeCallbacks(pollTask);
            pollTask = null;
        }
    }

    private void cancelPolling() {
        activeRequestId = "";
        stopPollingOnly();
        waitingBox.setVisibility(View.GONE);
        btnScanSetupQr.setEnabled(true);
        btnRequestAccess.setEnabled(true);
        btnRequestAccess.setText("Connect to Portal");
        appendFeed("▸ Cancelled.");
    }

    @Override
    protected void onDestroy() {
        stopPollingOnly();
        super.onDestroy();
    }
}
