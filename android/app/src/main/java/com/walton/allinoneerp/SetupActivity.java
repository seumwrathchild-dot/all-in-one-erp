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
import android.widget.TextView;
import android.widget.Toast;

import androidx.activity.result.ActivityResultLauncher;
import androidx.appcompat.app.AppCompatActivity;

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
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;

public class SetupActivity extends AppCompatActivity {

    public static final String PREFS = "walton_erp_prefs";
    public static final String KEY_URL = "portal_url";
    public static final String KEY_DEVICE = "device_name";

    private EditText inputServerUrl;
    private EditText inputDeviceName;
    private Button btnScanSetupQr;
    private Button btnRequestAccess;
    private LinearLayout waitingBox;
    private TextView waitingCodeTxt;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private volatile String activeRequestId = "";
    private volatile String activeBaseUrl = "";
    private Runnable pollTask = null;

    private final ActivityResultLauncher<ScanOptions> qrLauncher = registerForActivityResult(
            new ScanContract(),
            result -> {
                if (result == null || result.getContents() == null || result.getContents().trim().isEmpty()) {
                    return;
                }
                List<String> candidates = extractCandidateUrls(result.getContents());
                if (candidates.isEmpty()) {
                    Toast.makeText(this, "Invalid Setup QR — scan the Setup QR in PC Settings.", Toast.LENGTH_LONG).show();
                    return;
                }
                inputServerUrl.setText(candidates.get(0));
                Toast.makeText(this, "QR scanned — sending permission request...", Toast.LENGTH_SHORT).show();
                sendAccessRequestWithCandidates(candidates);
            }
    );

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_setup);

        TextView setupTitle = findViewById(R.id.setupTitle);
        setupTitle.setText(BuildConfig.TOP_TITLE);
        TextView versionLabel = findViewById(R.id.versionLabel);
        versionLabel.setText("v" + BuildConfig.VERSION_NAME + " · Scan Setup QR on PC, then approve access");

        inputServerUrl = findViewById(R.id.inputServerUrl);
        inputDeviceName = findViewById(R.id.inputDeviceName);
        btnScanSetupQr = findViewById(R.id.btnScanSetupQr);
        btnRequestAccess = findViewById(R.id.btnRequestAccess);
        waitingBox = findViewById(R.id.waitingBox);
        waitingCodeTxt = findViewById(R.id.waitingCodeTxt);
        btnScanSetupQr.setBackgroundTintList(ColorStateList.valueOf(Color.parseColor(BuildConfig.THEME_HEX)));

        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        String existingUrl = prefs.getString(KEY_URL, "");
        if (!existingUrl.isEmpty()) inputServerUrl.setText(existingUrl);
        String defaultName = Build.MANUFACTURER + " " + Build.MODEL;
        String existingName = prefs.getString(KEY_DEVICE, defaultName);
        inputDeviceName.setText(existingName);

        btnScanSetupQr.setOnClickListener(v -> launchSetupQrScanner());
        btnRequestAccess.setOnClickListener(v -> sendAccessRequest());
        findViewById(R.id.btnCancelRequest).setOnClickListener(v -> cancelPolling());
        findViewById(R.id.btnCheckUpdateSetup).setOnClickListener(v -> UpdateChecker.checkForUpdate(this, false));
    }

    private void launchSetupQrScanner() {
        ScanOptions options = new ScanOptions();
        options.setPrompt("Scan Setup QR from PC Settings → Phone Apps");
        options.setBeepEnabled(true);
        options.setOrientationLocked(false);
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
        btnRequestAccess.setText("Sending request...");

        final int timeoutMs = candidates.size() > 1 ? 5000 : 10000;

        new Thread(() -> {
            String lastErr = "Could not reach server";
            String lastUrl = candidates.get(0);
            for (String baseUrl : candidates) {
                lastUrl = baseUrl;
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
                        continue;
                    }

                    activeBaseUrl = baseUrl;
                    activeRequestId = resp.getString("requestId");
                    final String verifyCode = resp.optString("code", "--- ---");
                    final String matchedUrl = baseUrl;
                    SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
                    prefs.edit().putString(KEY_URL, matchedUrl).putString(KEY_DEVICE, deviceName).apply();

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
                } finally {
                    if (conn != null) conn.disconnect();
                }
            }

            final String failMsg = "Request failed (" + lastUrl + "): " + lastErr;
            runOnUiThread(() -> {
                btnScanSetupQr.setEnabled(true);
                btnRequestAccess.setEnabled(true);
                btnRequestAccess.setText("Request Access from PC");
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
                                runOnUiThread(() -> onApproved(baseUrl, tok));
                                return;
                            }
                            if ("denied".equals(st)) {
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
        btnRequestAccess.setText("Request Access from PC");
    }

    @Override
    protected void onDestroy() {
        stopPollingOnly();
        super.onDestroy();
    }
}
