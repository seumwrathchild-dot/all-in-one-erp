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

import androidx.appcompat.app.AppCompatActivity;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;

public class SetupActivity extends AppCompatActivity {

    public static final String PREFS = "walton_erp_prefs";
    public static final String KEY_URL = "portal_url";
    public static final String KEY_DEVICE = "device_name";

    private EditText inputServerUrl;
    private EditText inputDeviceName;
    private Button btnRequestAccess;
    private LinearLayout waitingBox;
    private TextView waitingCodeTxt;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private volatile String activeRequestId = "";
    private volatile String activeBaseUrl = "";
    private Runnable pollTask = null;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_setup);

        TextView setupTitle = findViewById(R.id.setupTitle);
        setupTitle.setText(BuildConfig.TOP_TITLE);
        TextView versionLabel = findViewById(R.id.versionLabel);
        versionLabel.setText("v" + BuildConfig.VERSION_NAME + " · No QR needed — approve from your PC");

        inputServerUrl = findViewById(R.id.inputServerUrl);
        inputDeviceName = findViewById(R.id.inputDeviceName);
        btnRequestAccess = findViewById(R.id.btnRequestAccess);
        waitingBox = findViewById(R.id.waitingBox);
        waitingCodeTxt = findViewById(R.id.waitingCodeTxt);
        btnRequestAccess.setBackgroundTintList(ColorStateList.valueOf(Color.parseColor(BuildConfig.THEME_HEX)));

        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        String existingUrl = prefs.getString(KEY_URL, "");
        if (!existingUrl.isEmpty()) inputServerUrl.setText(existingUrl);
        String defaultName = Build.MANUFACTURER + " " + Build.MODEL;
        String existingName = prefs.getString(KEY_DEVICE, defaultName);
        inputDeviceName.setText(existingName);

        btnRequestAccess.setOnClickListener(v -> sendAccessRequest());
        findViewById(R.id.btnCancelRequest).setOnClickListener(v -> cancelPolling());
        findViewById(R.id.btnCheckUpdateSetup).setOnClickListener(v -> UpdateChecker.checkForUpdate(this, false));
    }

    private String normalizeBaseUrl(String raw) {
        String s = raw == null ? "" : raw.trim();
        if (s.isEmpty()) return "";
        if (!s.startsWith("http://") && !s.startsWith("https://")) {
            s = s.matches(".*\\d+\\.\\d+\\.\\d+\\.\\d+.*") ? "http://" + s : "https://" + s;
        }
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    private void sendAccessRequest() {
        final String baseUrl = normalizeBaseUrl(inputServerUrl.getText().toString());
        final String deviceName = inputDeviceName.getText().toString().trim();
        if (baseUrl.length() < 10) {
            Toast.makeText(this, "Enter a valid Portal URL", Toast.LENGTH_SHORT).show();
            return;
        }
        activeBaseUrl = baseUrl;
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        prefs.edit().putString(KEY_URL, baseUrl).putString(KEY_DEVICE, deviceName).apply();

        btnRequestAccess.setEnabled(false);
        btnRequestAccess.setText("Sending request...");

        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(baseUrl + "/api/auth/device-request").openConnection();
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(10000);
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
                    throw new Exception(resp.optString("error", "HTTP " + code));
                }

                activeRequestId = resp.getString("requestId");
                final String verifyCode = resp.optString("code", "--- ---");
                runOnUiThread(() -> {
                    waitingCodeTxt.setText("Code: " + verifyCode);
                    waitingBox.setVisibility(View.VISIBLE);
                    btnRequestAccess.setText("Waiting for PC approval...");
                    startPolling();
                });
            } catch (Exception e) {
                runOnUiThread(() -> {
                    btnRequestAccess.setEnabled(true);
                    btnRequestAccess.setText("Request Access from PC");
                    Toast.makeText(SetupActivity.this, "Request failed: " + e.getMessage(), Toast.LENGTH_LONG).show();
                });
            } finally {
                if (conn != null) conn.disconnect();
            }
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
        btnRequestAccess.setEnabled(true);
        btnRequestAccess.setText("Request Access from PC");
    }

    @Override
    protected void onDestroy() {
        stopPollingOnly();
        super.onDestroy();
    }
}
