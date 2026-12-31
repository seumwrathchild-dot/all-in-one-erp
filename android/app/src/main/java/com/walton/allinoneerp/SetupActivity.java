package com.walton.allinoneerp;

import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.widget.Button;
import android.widget.EditText;
import android.widget.TextView;
import android.widget.Toast;

import androidx.activity.result.ActivityResultLauncher;
import androidx.appcompat.app.AppCompatActivity;

import com.journeyapps.barcodescanner.ScanContract;
import com.journeyapps.barcodescanner.ScanOptions;

public class SetupActivity extends AppCompatActivity {

    public static final String PREFS = "walton_erp_prefs";
    public static final String KEY_URL = "portal_url";

    private EditText inputServerUrl;

    private final ActivityResultLauncher<ScanOptions> qrLauncher = registerForActivityResult(
        new ScanContract(),
        result -> {
            if (result.getContents() != null) {
                String scanned = result.getContents().trim();
                if (scanned.startsWith("http://") || scanned.startsWith("https://")) {
                    saveAndOpen(scanned);
                } else {
                    Toast.makeText(this, "Invalid QR URL: " + scanned, Toast.LENGTH_LONG).show();
                }
            }
        }
    );

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_setup);

        inputServerUrl = findViewById(R.id.inputServerUrl);
        TextView versionLabel = findViewById(R.id.versionLabel);
        versionLabel.setText("v" + BuildConfig.VERSION_NAME + " · Connect to your portal PC");

        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        String existing = prefs.getString(KEY_URL, "");
        if (!existing.isEmpty()) inputServerUrl.setText(existing);

        Button btnScanQr = findViewById(R.id.btnScanQr);
        btnScanQr.setOnClickListener(v -> {
            ScanOptions opts = new ScanOptions();
            opts.setPrompt("Scan the 'Auto-Pair App' QR code from Settings on your PC");
            opts.setBeepEnabled(true);
            opts.setOrientationLocked(false);
            qrLauncher.launch(opts);
        });

        Button btnSaveUrl = findViewById(R.id.btnSaveUrl);
        btnSaveUrl.setOnClickListener(v -> {
            String raw = inputServerUrl.getText().toString().trim();
            if (!raw.startsWith("http://") && !raw.startsWith("https://")) {
                raw = "https://" + raw;
            }
            if (raw.length() < 10) {
                Toast.makeText(this, "Enter a valid Portal URL", Toast.LENGTH_SHORT).show();
                return;
            }
            saveAndOpen(raw);
        });

        Button btnCheckUpdate = findViewById(R.id.btnCheckUpdateSetup);
        btnCheckUpdate.setOnClickListener(v -> UpdateChecker.checkForUpdate(this, false));
    }

    private void saveAndOpen(String url) {
        SharedPreferences prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        // Strip /api/auth/pair?... when saving base URL, but launch the full pairing URL once
        String baseUrl = url;
        int pairIdx = url.indexOf("/api/auth/pair");
        if (pairIdx > 0) baseUrl = url.substring(0, pairIdx);
        while (baseUrl.endsWith("/")) baseUrl = baseUrl.substring(0, baseUrl.length() - 1);

        prefs.edit().putString(KEY_URL, baseUrl).apply();
        Intent i = new Intent(this, MainActivity.class);
        i.putExtra("launch_url", url);
        i.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
        startActivity(i);
        finish();
    }
}
