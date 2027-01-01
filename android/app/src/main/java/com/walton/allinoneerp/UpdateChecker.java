package com.walton.allinoneerp;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.ProgressDialog;
import android.content.Intent;
import android.net.Uri;
import android.os.Environment;
import android.widget.Toast;

import androidx.core.content.FileProvider;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;

public class UpdateChecker {

    private static class ReleaseInfo {
        final String version;
        final String apkUrl;
        final String notes;
        ReleaseInfo(String version, String apkUrl, String notes) {
            this.version = version;
            this.apkUrl = apkUrl;
            this.notes = notes;
        }
    }

    /**
     * Checks https://github.com/<repo>/releases/latest via HTTP redirect (no API rate limit).
     * Returns null if unable to determine the tag from redirect headers.
     */
    private static ReleaseInfo fetchViaRedirect() {
        HttpURLConnection conn = null;
        try {
            String webUrl = "https://github.com/" + BuildConfig.GITHUB_REPO + "/releases/latest";
            conn = (HttpURLConnection) new URL(webUrl).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(8000);
            conn.setRequestProperty("User-Agent", "WaltonERP-Android/" + BuildConfig.VERSION_NAME);

            int code = conn.getResponseCode();
            String loc = conn.getHeaderField("Location");
            if ((code == 301 || code == 302 || code == 303 || code == 307 || code == 308) && loc != null) {
                int tagIdx = loc.indexOf("/releases/tag/");
                if (tagIdx != -1) {
                    String rawTag = loc.substring(tagIdx + "/releases/tag/".length()).trim();
                    int qIdx = rawTag.indexOf('?');
                    if (qIdx >= 0) rawTag = rawTag.substring(0, qIdx);
                    int hIdx = rawTag.indexOf('#');
                    if (hIdx >= 0) rawTag = rawTag.substring(0, hIdx);
                    if (!rawTag.isEmpty()) {
                        String ver = rawTag.replaceFirst("^[vV]", "").trim();
                        String apkUrl = "https://github.com/" + BuildConfig.GITHUB_REPO
                                + "/releases/download/" + rawTag + "/"
                                + BuildConfig.APK_PREFIX + "v" + ver + ".apk";
                        return new ReleaseInfo(ver, apkUrl, "New update ready from GitHub Releases.");
                    }
                }
            }
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
        return null;
    }

    /**
     * Fallback to GitHub REST API if the redirect check does not return a tag.
     */
    private static ReleaseInfo fetchViaApi(Activity activity, boolean silentIfLatest) throws Exception {
        HttpURLConnection conn = null;
        try {
            String apiUrl = "https://api.github.com/repos/" + BuildConfig.GITHUB_REPO + "/releases/latest";
            conn = (HttpURLConnection) new URL(apiUrl).openConnection();
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(8000);
            conn.setRequestProperty("Accept", "application/vnd.github+json");
            conn.setRequestProperty("User-Agent", "WaltonERP-Android/" + BuildConfig.VERSION_NAME);

            int code = conn.getResponseCode();
            if (code == 404) {
                if (!silentIfLatest) {
                    activity.runOnUiThread(() ->
                        Toast.makeText(activity, "No GitHub release published yet (current v" + BuildConfig.VERSION_NAME + ")", Toast.LENGTH_SHORT).show()
                    );
                }
                return null;
            }
            if (code < 200 || code >= 300) {
                if (!silentIfLatest) {
                    activity.runOnUiThread(() ->
                        Toast.makeText(activity, "Update check failed (HTTP " + code + ")", Toast.LENGTH_SHORT).show()
                    );
                }
                return null;
            }

            BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream()));
            StringBuilder sb = new StringBuilder();
            String line;
            while ((line = br.readLine()) != null) sb.append(line);
            br.close();

            JSONObject rel = new JSONObject(sb.toString());
            String tag = rel.optString("tag_name", "").replaceFirst("^[vV]", "").trim();
            String notes = rel.optString("body", "New update available.").trim();
            if (notes.length() > 400) notes = notes.substring(0, 400) + "...";

            String apkUrl = "";
            JSONArray assets = rel.optJSONArray("assets");
            if (assets != null) {
                String prefix = BuildConfig.APK_PREFIX.toLowerCase();
                for (int i = 0; i < assets.length(); i++) {
                    JSONObject a = assets.getJSONObject(i);
                    String lower = a.optString("name", "").toLowerCase();
                    if (lower.endsWith(".apk") && lower.startsWith(prefix)) {
                        apkUrl = a.optString("browser_download_url", "");
                        break;
                    }
                }
                if (apkUrl.isEmpty()) {
                    for (int i = 0; i < assets.length(); i++) {
                        JSONObject a = assets.getJSONObject(i);
                        String lower = a.optString("name", "").toLowerCase();
                        if (lower.endsWith(".apk")) {
                            apkUrl = a.optString("browser_download_url", "");
                            break;
                        }
                    }
                }
            }
            return new ReleaseInfo(tag, apkUrl, notes);
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public static void checkForUpdate(Activity activity, boolean silentIfLatest) {
        new Thread(() -> {
            try {
                // 1) Primary: rate-limit-free GitHub web redirect
                ReleaseInfo info = fetchViaRedirect();
                // 2) Fallback: GitHub REST API (if redirect didn't resolve)
                if (info == null) {
                    info = fetchViaApi(activity, silentIfLatest);
                    if (info == null) return;
                }

                if (!info.apkUrl.isEmpty() && isNewerVersion(info.version, BuildConfig.VERSION_NAME)) {
                    final String dlUrl = info.apkUrl;
                    final String newVer = info.version;
                    final String relNotes = info.notes;
                    activity.runOnUiThread(() -> new AlertDialog.Builder(activity)
                        .setTitle("Update Available: v" + newVer)
                        .setMessage("Current: v" + BuildConfig.VERSION_NAME + "\n\n" + relNotes)
                        .setPositiveButton("Download & Install", (d, w) -> downloadAndInstall(activity, dlUrl, newVer))
                        .setNegativeButton("Later", null)
                        .show());
                } else if (!silentIfLatest) {
                    activity.runOnUiThread(() ->
                        Toast.makeText(activity, "Already up to date (v" + BuildConfig.VERSION_NAME + ")", Toast.LENGTH_SHORT).show()
                    );
                }
            } catch (Exception e) {
                if (!silentIfLatest) {
                    activity.runOnUiThread(() ->
                        Toast.makeText(activity, "Update check error: " + e.getMessage(), Toast.LENGTH_SHORT).show()
                    );
                }
            }
        }).start();
    }

    private static boolean isNewerVersion(String remote, String local) {
        if (remote == null || remote.isEmpty()) return false;
        String[] rp = remote.split("\\.");
        String[] lp = local.split("\\.");
        int max = Math.max(rp.length, lp.length);
        for (int i = 0; i < max; i++) {
            int rv = i < rp.length ? parseIntSafe(rp[i]) : 0;
            int lv = i < lp.length ? parseIntSafe(lp[i]) : 0;
            if (rv > lv) return true;
            if (rv < lv) return false;
        }
        return false;
    }

    private static int parseIntSafe(String s) {
        try { return Integer.parseInt(s.replaceAll("[^0-9]", "")); } catch (Exception e) { return 0; }
    }

    @SuppressWarnings("deprecation")
    private static void downloadAndInstall(Activity activity, String urlStr, String version) {
        ProgressDialog pd = new ProgressDialog(activity);
        pd.setTitle("Downloading v" + version);
        pd.setProgressStyle(ProgressDialog.STYLE_HORIZONTAL);
        pd.setMax(100);
        pd.setCancelable(false);
        pd.show();

        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                File dir = activity.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                if (dir != null && !dir.exists()) dir.mkdirs();
                File outFile = new File(dir, BuildConfig.APK_PREFIX + "v" + version + ".apk");

                conn = (HttpURLConnection) new URL(urlStr).openConnection();
                conn.setInstanceFollowRedirects(true);
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(30000);
                conn.connect();

                int total = conn.getContentLength();
                BufferedInputStream in = new BufferedInputStream(conn.getInputStream());
                FileOutputStream out = new FileOutputStream(outFile);
                byte[] buf = new byte[8192];
                long done = 0;
                int n;
                while ((n = in.read(buf)) != -1) {
                    out.write(buf, 0, n);
                    done += n;
                    if (total > 0) {
                        int pct = (int) ((done * 100) / total);
                        activity.runOnUiThread(() -> pd.setProgress(pct));
                    }
                }
                out.flush();
                out.close();
                in.close();

                activity.runOnUiThread(() -> {
                    pd.dismiss();
                    Uri uri = FileProvider.getUriForFile(activity, BuildConfig.APPLICATION_ID + ".fileprovider", outFile);
                    Intent intent = new Intent(Intent.ACTION_VIEW);
                    intent.setDataAndType(uri, "application/vnd.android.package-archive");
                    intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                    activity.startActivity(intent);
                });
            } catch (Exception e) {
                activity.runOnUiThread(() -> {
                    pd.dismiss();
                    Toast.makeText(activity, "Download failed: " + e.getMessage(), Toast.LENGTH_LONG).show();
                });
            } finally {
                if (conn != null) conn.disconnect();
            }
        }).start();
    }
}
