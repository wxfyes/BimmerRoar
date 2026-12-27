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
    public static final String BUILT_NATIVE_VERSION = "1.9.5";

    private static final String PREFS = "bimmer_ota_prefs";
    private static final String KEY_ACTIVE_FOLDER = "active_folder";
    private static final String KEY_LEGACY_ACTIVE_DIR = "active_dir";
    private static final String KEY_ACTIVE_VER = "active_ver";
    private static final String KEY_ACTIVE_VERIFIED = "active_verified";
    private static final String KEY_BOOT_ATTEMPTS = "boot_attempts";
    private static final String KEY_NATIVE_VER = "built_native_ver";
    private static final int MAX_UNVERIFIED_BOOT_ATTEMPTS = 3;

    public interface Callback {
        void onProgress(String stage, int percent);
        void onSuccess(String version, String dirPath);
        void onError(String message);
    }

    private OtaUpdater() {}

    private static File getBundlesRoot(Context ctx) {
        return new File(ctx.getFilesDir(), "ota_bundles");
    }

    private static String resolveActiveFolderName(SharedPreferences sp) {
        String folder = sp.getString(KEY_ACTIVE_FOLDER, "");
        if (folder != null && !folder.isEmpty()) {
            return folder;
        }
        String legacyDir = sp.getString(KEY_LEGACY_ACTIVE_DIR, "");
        if (legacyDir != null && !legacyDir.isEmpty()) {
            String name = new File(legacyDir).getName();
            if (!name.isEmpty()) {
                sp.edit()
                        .putString(KEY_ACTIVE_FOLDER, name)
                        .remove(KEY_LEGACY_ACTIVE_DIR)
                        .commit();
                return name;
            }
        }
        return "";
    }

    /**
     * 启动时检查是否应应用已下载的热更目录：
     * 1. 若覆盖安装了新版原生 APK，则清空旧 OTA 并使用最新内置底包
     * 2. 若热更包已通过 confirmReady 健康验证，则永久直接启动、永不再触发误回滚
     * 3. 若未验证的新包连续 3 次启动均未确认成功，才判定坏包安全回滚，100% 永不变砖！
     */
    public static String resolveStartupBasePath(Context ctx) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String savedNative = sp.getString(KEY_NATIVE_VER, "");
        if (!BUILT_NATIVE_VERSION.equals(savedNative)) {
            clearAllOta(ctx);
            return null;
        }

        String activeFolder = resolveActiveFolderName(sp);
        if (activeFolder.isEmpty()) {
            return null;
        }

        File targetDir = new File(getBundlesRoot(ctx), activeFolder);
        File index = new File(targetDir, "index.html");
        if (!index.isFile() || index.length() <= 64) {
            clearAllOta(ctx);
            return null;
        }

        if (sp.getBoolean(KEY_ACTIVE_VERIFIED, false)) {
            return targetDir.getAbsolutePath();
        }

        int attempts = sp.getInt(KEY_BOOT_ATTEMPTS, 0);
        if (attempts >= MAX_UNVERIFIED_BOOT_ATTEMPTS) {
            clearAllOta(ctx);
            return null;
        }

        sp.edit().putInt(KEY_BOOT_ATTEMPTS, attempts + 1).commit();
        return targetDir.getAbsolutePath();
    }

    /** 前端正常启动渲染后调用：同步落盘确认本次热更健康，并按目录名精确清理旧版本目录 */
    public static void confirmReady(Context ctx) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String activeFolder = resolveActiveFolderName(sp);
        if (activeFolder.isEmpty()) return;

        sp.edit()
                .putBoolean(KEY_ACTIVE_VERIFIED, true)
                .putInt(KEY_BOOT_ATTEMPTS, 0)
                .commit();

        File root = getBundlesRoot(ctx);
        if (root.isDirectory()) {
            File[] children = root.listFiles();
            if (children != null) {
                for (File child : children) {
                    if (!activeFolder.equals(child.getName())) {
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
                .remove(KEY_ACTIVE_FOLDER)
                .remove(KEY_LEGACY_ACTIVE_DIR)
                .remove(KEY_ACTIVE_VER)
                .putBoolean(KEY_ACTIVE_VERIFIED, false)
                .putInt(KEY_BOOT_ATTEMPTS, 0)
                .putString(KEY_NATIVE_VER, BUILT_NATIVE_VERSION)
                .commit();
        deleteRecursively(getBundlesRoot(ctx));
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
                String folderName = safeVer + "_" + System.currentTimeMillis();
                File root = getBundlesRoot(ctx);
                File targetDir = new File(root, folderName);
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
                        .putString(KEY_ACTIVE_FOLDER, folderName)
                        .remove(KEY_LEGACY_ACTIVE_DIR)
                        .putString(KEY_ACTIVE_VER, targetVersion != null ? targetVersion : "")
                        .putBoolean(KEY_ACTIVE_VERIFIED, false)
                        .putInt(KEY_BOOT_ATTEMPTS, 0)
                        .putString(KEY_NATIVE_VER, BUILT_NATIVE_VERSION)
                        .commit();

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
