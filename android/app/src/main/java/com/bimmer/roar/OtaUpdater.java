package com.bimmer.roar;

import android.content.Context;
import android.content.SharedPreferences;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.zip.Inflater;
import java.util.zip.InflaterInputStream;

/**
 * BimmerRoar Android 零依赖 OTA 热更新器（BRP1 + RFC1951 raw deflate + SHA-256 校验 + 防变砖自动回滚）
 */
public final class OtaUpdater {
    public static final String BUILT_NATIVE_VERSION = "1.9.2";

    private static final String PREFS = "bimmer_ota_prefs";
    private static final String KEY_ACTIVE_DIR = "active_dir";
    private static final String KEY_ACTIVE_VER = "active_ver";
    private static final String KEY_PENDING_BOOT = "pending_boot";
    private static final String KEY_NATIVE_VER = "built_native_ver";

    public interface Callback {
        void onProgress(String stage, int percent);
        void onSuccess(String version, String dirPath);
        void onError(String message);
    }

    private OtaUpdater() {}

    /**
     * 启动时检查是否应应用已下载的热更目录；若上次热更未能正常渲染（pending_boot 仍为 true），
     * 或 App 刚通过安装新 APK 升级了原生底包，则自动安全回滚回内置底包，100% 永不变砖！
     */
    public static String resolveStartupBasePath(Context ctx) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String savedNative = sp.getString(KEY_NATIVE_VER, "");
        if (!BUILT_NATIVE_VERSION.equals(savedNative)) {
            clearAllOta(ctx);
            sp.edit().putString(KEY_NATIVE_VER, BUILT_NATIVE_VERSION).apply();
            return null;
        }

        String activeDir = sp.getString(KEY_ACTIVE_DIR, null);
        boolean pendingBoot = sp.getBoolean(KEY_PENDING_BOOT, false);
        if (pendingBoot) {
            // 上一次热更包启动异常未调用 confirmReady，自动回滚到内置底包
            clearAllOta(ctx);
            return null;
        }

        if (activeDir != null && !activeDir.isEmpty()) {
            File index = new File(activeDir, "index.html");
            if (index.isFile() && index.length() > 64) {
                sp.edit().putBoolean(KEY_PENDING_BOOT, true).apply();
                return activeDir;
            }
            clearAllOta(ctx);
        }
        return null;
    }

    /** 前端正常启动渲染后调用：确认本次热更健康，解除回滚标记并清理旧版本目录 */
    public static void confirmReady(Context ctx) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        sp.edit().putBoolean(KEY_PENDING_BOOT, false).apply();
        String activeDir = sp.getString(KEY_ACTIVE_DIR, "");
        File root = new File(ctx.getFilesDir(), "ota_bundles");
        if (root.isDirectory()) {
            File[] children = root.listFiles();
            if (children != null) {
                for (File child : children) {
                    if (!child.getAbsolutePath().equals(activeDir)) {
                        deleteRecursively(child);
                    }
                }
            }
        }
    }

    public static String getCurrentOtaVersion(Context ctx) {
        return ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_ACTIVE_VER, "");
    }

    public static void clearAllOta(Context ctx) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        sp.edit()
                .remove(KEY_ACTIVE_DIR)
                .remove(KEY_ACTIVE_VER)
                .putBoolean(KEY_PENDING_BOOT, false)
                .putString(KEY_NATIVE_VER, BUILT_NATIVE_VERSION)
                .apply();
        deleteRecursively(new File(ctx.getFilesDir(), "ota_bundles"));
    }

    /** 后台线程下载 BRP1 热更包 -> SHA-256 校验 -> 解压校验 index.html -> 回调切换目录 */
    public static void downloadAndInstall(
            Context ctx,
            String bundleUrl,
            String targetVersion,
            String expectedSha256,
            Callback cb
    ) {
        new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                cb.onProgress("downloading", 5);
                URL url = new URL(bundleUrl);
                conn = (HttpURLConnection) url.openConnection();
                conn.setConnectTimeout(20000);
                conn.setReadTimeout(240000);
                conn.setRequestProperty("Cache-Control", "no-cache");
                int code = conn.getResponseCode();
                if (code < 200 || code >= 300) {
                    cb.onError("更新包下载失败（HTTP " + code + "）");
                    return;
                }

                long total = conn.getContentLengthLong();
                ByteArrayOutputStream compressedOut = new ByteArrayOutputStream();
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                try (InputStream is = conn.getInputStream()) {
                    byte[] buf = new byte[16384];
                    long downloaded = 0;
                    int lastPct = 5;
                    int n;
                    while ((n = is.read(buf)) > 0) {
                        compressedOut.write(buf, 0, n);
                        md.update(buf, 0, n);
                        downloaded += n;
                        if (total > 0) {
                            int pct = 5 + (int) Math.min(70, (downloaded * 70L) / total);
                            if (pct - lastPct >= 3) {
                                lastPct = pct;
                                cb.onProgress("downloading", pct);
                            }
                        }
                    }
                }

                byte[] compressed = compressedOut.toByteArray();
                if (compressed.length < 16) {
                    cb.onError("更新包内容为空或损坏");
                    return;
                }

                if (expectedSha256 != null && !expectedSha256.trim().isEmpty()) {
                    String actual = toHex(md.digest());
                    if (!actual.equalsIgnoreCase(expectedSha256.trim())) {
                        cb.onError("更新包完整性校验失败，请重试");
                        return;
                    }
                }

                cb.onProgress("extracting", 80);
                String safeVer = (targetVersion != null ? targetVersion : "latest")
                        .replaceAll("[^a-zA-Z0-9._-]", "_");
                File root = new File(ctx.getFilesDir(), "ota_bundles");
                File targetDir = new File(root, safeVer + "_" + System.currentTimeMillis());
                if (!targetDir.mkdirs() && !targetDir.isDirectory()) {
                    cb.onError("无法创建本地更新目录");
                    return;
                }

                String canonicalRoot = targetDir.getCanonicalPath() + File.separator;
                Inflater inflater = new Inflater(true); // RFC 1951 raw deflate
                try (DataInputStream dis = new DataInputStream(
                        new InflaterInputStream(new ByteArrayInputStream(compressed), inflater, 32768))) {
                    byte[] magic = new byte[4];
                    dis.readFully(magic);
                    if (magic[0] != 'B' || magic[1] != 'R' || magic[2] != 'P' || magic[3] != '1') {
                        deleteRecursively(targetDir);
                        cb.onError("更新包格式异常（非 BRP1）");
                        return;
                    }
                    int fileCount = dis.readInt();
                    if (fileCount <= 0 || fileCount > 5000) {
                        deleteRecursively(targetDir);
                        cb.onError("更新包文件列表异常");
                        return;
                    }
                    byte[] copyBuf = new byte[16384];
                    for (int i = 0; i < fileCount; i++) {
                        int pathLen = dis.readUnsignedShort();
                        byte[] pathBytes = new byte[pathLen];
                        dis.readFully(pathBytes);
                        String relPath = new String(pathBytes, StandardCharsets.UTF_8);
                        int fileLen = dis.readInt();
                        if (relPath.contains("..") || relPath.startsWith("/") || relPath.startsWith("\\") || fileLen < 0) {
                            deleteRecursively(targetDir);
                            cb.onError("检测到非法文件路径，已中止更新");
                            return;
                        }
                        File outFile = new File(targetDir, relPath);
                        if (!outFile.getCanonicalPath().startsWith(canonicalRoot)) {
                            deleteRecursively(targetDir);
                            cb.onError("文件路径越界，已中止更新");
                            return;
                        }
                        File parent = outFile.getParentFile();
                        if (parent != null && !parent.exists()) {
                            parent.mkdirs();
                        }
                        try (FileOutputStream fos = new FileOutputStream(outFile)) {
                            int rem = fileLen;
                            while (rem > 0) {
                                int read = dis.read(copyBuf, 0, Math.min(copyBuf.length, rem));
                                if (read < 0) {
                                    throw new IllegalStateException("Unexpected EOF");
                                }
                                fos.write(copyBuf, 0, read);
                                rem -= read;
                            }
                        }
                    }
                } finally {
                    inflater.end();
                }

                File index = new File(targetDir, "index.html");
                if (!index.isFile() || index.length() < 64) {
                    deleteRecursively(targetDir);
                    cb.onError("热更包缺少入口页面，已保持当前版本");
                    return;
                }

                cb.onProgress("applying", 96);
                SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
                sp.edit()
                        .putString(KEY_ACTIVE_DIR, targetDir.getAbsolutePath())
                        .putString(KEY_ACTIVE_VER, targetVersion != null ? targetVersion : "")
                        .putBoolean(KEY_PENDING_BOOT, true)
                        .putString(KEY_NATIVE_VER, BUILT_NATIVE_VERSION)
                        .apply();

                cb.onProgress("done", 100);
                cb.onSuccess(targetVersion != null ? targetVersion : "", targetDir.getAbsolutePath());
            } catch (Throwable t) {
                cb.onError("更新失败：" + (t.getMessage() != null ? t.getMessage() : "网络异常"));
            } finally {
                if (conn != null) {
                    conn.disconnect();
                }
            }
        }, "BimmerRoar-OTA").start();
    }

    private static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format(Locale.US, "%02x", b & 0xff));
        }
        return sb.toString();
    }

    private static void deleteRecursively(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] children = f.listFiles();
            if (children != null) {
                for (File c : children) {
                    deleteRecursively(c);
                }
            }
        }
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }
}
