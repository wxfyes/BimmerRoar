package com.bimmer.roar;

import android.Manifest;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.location.LocationManager;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.ServerPath;
import java.io.File;
import java.io.FileOutputStream;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/**
 * BimmerRoar Android 原生增强主控：
 * 1. 引擎运行时阻止 WebView 息屏/切后台暂停音频与定时器（彻底根治锁屏断音）
 * 2. 联动 RoarForegroundService 提供前台通知保活、锁屏 GPS 与惯导推流
 * 3. 通过 AudioManager.AudioDeviceCallback 零危险权限监听车载蓝牙/USB 音频路由，
 *    支持连上车机自动点火、下车断开自动熄火
 */
public class MainActivity extends BridgeActivity {
    private static final int REQ_NOTIF_PERM = 20261;
    private static final int REQ_LOC_PERM = 20262;

    private static WeakReference<MainActivity> activeInstance = new WeakReference<>(null);
    private static volatile boolean foreground = true;
    private static volatile boolean engineRunning = false;
    private static volatile boolean autoStopOnDisconnect = true;
    private volatile boolean permDialogActive = false;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private AudioManager audioManager;
    private AudioDeviceCallback audioDeviceCallback;
    private boolean lastExternalConnected = false;
    private String lastExternalName = "";

    @Override
    protected void load() {
        // 在 Bridge 初始化前即指定已校验的 OTA 目录，首帧直接加载新版，彻底消除先载老包再重载与缓存竞态
        String otaBasePath = OtaUpdater.resolveStartupBasePath(this);
        if (otaBasePath != null) {
            bridgeBuilder.setServerPath(new ServerPath(ServerPath.PathType.BASE_PATH, otaBasePath));
        }
        super.load();
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        activeInstance = new WeakReference<>(this);
        foreground = true;

        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView != null) {
            WebSettings settings = webView.getSettings();
            settings.setMediaPlaybackRequiresUserGesture(false);
            settings.setGeolocationEnabled(true);
            webView.addJavascriptInterface(new AndroidRoarBridge(), "BimmerAndroid");
        }

        setupAudioRouteMonitor();
    }

    @Override
    public void onResume() {
        super.onResume();
        activeInstance = new WeakReference<>(this);
        foreground = true;
    }

    @Override
    public void onPause() {
        foreground = false;
        super.onPause();
        // 引擎点火运行期间，阻止 Capacitor/Chromium 暂停 WebView 音频渲染与 JS 定时器
        if (engineRunning) {
            keepWebViewAlive();
        }
    }

    @Override
    public void onStop() {
        foreground = false;
        super.onStop();
        if (engineRunning) {
            keepWebViewAlive();
        }
    }

    @Override
    public void onDestroy() {
        teardownAudioRouteMonitor();
        if (engineRunning) {
            engineRunning = false;
            stopRoarServiceInternal();
        }
        super.onDestroy();
    }

    private void keepWebViewAlive() {
        try {
            WebView wv = getBridge() != null ? getBridge().getWebView() : null;
            if (wv != null) {
                wv.onResume();
                wv.resumeTimers();
            }
        } catch (Throwable ignored) {
        }
    }

    private void setupAudioRouteMonitor() {
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        if (audioManager == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return;

        audioDeviceCallback = new AudioDeviceCallback() {
            @Override
            public void onAudioDevicesAdded(AudioDeviceInfo[] addedDevices) {
                checkAndNotifyAudioRoute(false);
            }

            @Override
            public void onAudioDevicesRemoved(AudioDeviceInfo[] removedDevices) {
                checkAndNotifyAudioRoute(false);
            }
        };
        audioManager.registerAudioDeviceCallback(audioDeviceCallback, mainHandler);
        updateCurrentExternalRouteSnapshot();
    }

    private void teardownAudioRouteMonitor() {
        if (audioManager != null && audioDeviceCallback != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                audioManager.unregisterAudioDeviceCallback(audioDeviceCallback);
            } catch (Throwable ignored) {
            }
        }
        audioDeviceCallback = null;
    }

    private boolean isExternalCarOutputDevice(AudioDeviceInfo dev) {
        if (dev == null || !dev.isSink()) return false;
        int type = dev.getType();
        if (type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
                || type == AudioDeviceInfo.TYPE_USB_DEVICE
                || type == AudioDeviceInfo.TYPE_USB_HEADSET
                || type == AudioDeviceInfo.TYPE_AUX_LINE) {
            return true;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (type == AudioDeviceInfo.TYPE_BLE_HEADSET
                    || type == AudioDeviceInfo.TYPE_BLE_SPEAKER
                    || type == AudioDeviceInfo.TYPE_BLE_BROADCAST) {
                return true;
            }
        }
        return false;
    }

    private String updateCurrentExternalRouteSnapshot() {
        if (audioManager == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            lastExternalConnected = false;
            lastExternalName = "";
            return "手机扬声器";
        }
        AudioDeviceInfo[] outs = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
        for (AudioDeviceInfo dev : outs) {
            if (isExternalCarOutputDevice(dev)) {
                lastExternalConnected = true;
                CharSequence pName = dev.getProductName();
                String name = (pName != null && pName.length() > 0) ? pName.toString().trim() : "车载蓝牙";
                lastExternalName = name;
                return name;
            }
        }
        lastExternalConnected = false;
        lastExternalName = "";
        return "手机扬声器";
    }

    private void checkAndNotifyAudioRoute(boolean isInitial) {
        boolean prevConnected = lastExternalConnected;
        String currentOutput = updateCurrentExternalRouteSnapshot();
        if (!isInitial && prevConnected == lastExternalConnected) {
            return;
        }

        // 若开启断开自动熄火且外接车载蓝牙已断开，先停掉后台保活服务再通知前端 UI 同步熄火
        if (!isInitial && prevConnected && !lastExternalConnected && autoStopOnDisconnect && engineRunning) {
            engineRunning = false;
            stopRoarServiceInternal();
        }

        String safePort = escapeJs(lastExternalName);
        String safeOut = escapeJs(currentOutput);
        String js = String.format(
                Locale.US,
                "window.__onCarPlayStateChange&&window.__onCarPlayStateChange({connected:%s,portName:'%s',portType:'android_bt',currentOutput:'%s',isInitial:%s});",
                lastExternalConnected ? "true" : "false",
                safePort,
                safeOut,
                isInitial ? "true" : "false"
        );
        evalJs(js);
    }

    private boolean hasLocationPermissionInternal() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION)
                == PackageManager.PERMISSION_GRANTED
                || ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
    }

    private boolean isSystemGpsEnabled() {
        try {
            LocationManager lm = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
            return lm != null && lm.isProviderEnabled(LocationManager.GPS_PROVIDER);
        } catch (Throwable ignored) {
            return true;
        }
    }

    private void notifyLocationPermToJs(boolean granted) {
        boolean gpsOn = isSystemGpsEnabled();
        String js = String.format(
                Locale.US,
                "window.__onAndroidLocationPermResult&&window.__onAndroidLocationPermResult(%s,%s);",
                granted ? "true" : "false",
                gpsOn ? "true" : "false"
        );
        evalJs(js);
    }

    private void requestLocationPermissionInternal() {
        if (hasLocationPermissionInternal()) {
            if (engineRunning) {
                startRoarServiceInternal("BimmerRoar");
            }
            notifyLocationPermToJs(true);
            return;
        }
        if (permDialogActive) return;
        permDialogActive = true;
        java.util.ArrayList<String> perms = new java.util.ArrayList<>();
        perms.add(Manifest.permission.ACCESS_FINE_LOCATION);
        perms.add(Manifest.permission.ACCESS_COARSE_LOCATION);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            perms.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        ActivityCompat.requestPermissions(this, perms.toArray(new String[0]), REQ_LOC_PERM);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_LOC_PERM || requestCode == REQ_NOTIF_PERM) {
            permDialogActive = false;
        }
        if (requestCode == REQ_LOC_PERM) {
            boolean granted = hasLocationPermissionInternal();
            if (granted && engineRunning) {
                startRoarServiceInternal("BimmerRoar");
            }
            notifyLocationPermToJs(granted);
        }
    }

    private void requestNotificationPermissionIfNeeded() {
        if (permDialogActive) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                    != PackageManager.PERMISSION_GRANTED) {
                permDialogActive = true;
                ActivityCompat.requestPermissions(
                        this,
                        new String[]{Manifest.permission.POST_NOTIFICATIONS},
                        REQ_NOTIF_PERM
                );
            }
        }
    }

    private void startRoarServiceInternal(String carName) {
        requestNotificationPermissionIfNeeded();
        Intent intent = new Intent(this, RoarForegroundService.class);
        intent.setAction(RoarForegroundService.ACTION_START);
        intent.putExtra(RoarForegroundService.EXTRA_CAR_NAME, carName != null ? carName : "BimmerRoar");
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(intent);
            } else {
                startService(intent);
            }
        } catch (Throwable ignored) {
        }
    }

    private void stopRoarServiceInternal() {
        try {
            Intent intent = new Intent(this, RoarForegroundService.class);
            intent.setAction(RoarForegroundService.ACTION_STOP);
            stopService(intent);
        } catch (Throwable ignored) {
        }
    }

    private void evalJs(String script) {
        mainHandler.post(() -> {
            try {
                WebView wv = getBridge() != null ? getBridge().getWebView() : null;
                if (wv != null) {
                    wv.evaluateJavascript(script, null);
                }
            } catch (Throwable ignored) {
            }
        });
    }

    private static String escapeJs(String s) {
        if (s == null) return "";
        return s.replace("\\", "\\\\").replace("'", "\\'").replace("\n", " ").replace("\r", " ");
    }

    public static boolean isActivityInForeground() {
        return foreground;
    }

    public static void dispatchNativeTick(float dt) {
        MainActivity act = activeInstance.get();
        if (act == null || !engineRunning) return;
        String js = String.format(Locale.US, "window.__bimmerNativeTick&&window.__bimmerNativeTick(%.4f);", dt);
        act.evalJs(js);
    }

    public static void dispatchNativeGpsReady(boolean gpsEnabled) {
        MainActivity act = activeInstance.get();
        if (act == null) return;
        String js = String.format(
                Locale.US,
                "window.__onAndroidLocationPermResult&&window.__onAndroidLocationPermResult(true,%s);",
                gpsEnabled ? "true" : "false"
        );
        act.evalJs(js);
    }

    public static void dispatchNativeLocation(double lat, double lon, double speed, double accuracy, long timestamp) {
        MainActivity act = activeInstance.get();
        if (act == null || !engineRunning) return;
        String js = String.format(
                Locale.US,
                "window.__onNativeLocation&&window.__onNativeLocation({lat:%.7f,lon:%.7f,speed:%.3f,accuracy:%.2f,timestamp:%d});",
                lat, lon, speed, accuracy, timestamp
        );
        act.evalJs(js);
    }

    public static void dispatchNativeMotion(float horiz, float yaw, float hx, float hy, float hz) {
        MainActivity act = activeInstance.get();
        if (act == null || !engineRunning) return;
        String js = String.format(
                Locale.US,
                "window.__onNativeMotion&&window.__onNativeMotion({horiz:%.3f,yaw:%.3f,hx:%.3f,hy:%.3f,hz:%.3f});",
                horiz, yaw, hx, hy, hz
        );
        act.evalJs(js);
    }

    public class AndroidRoarBridge {
        @JavascriptInterface
        public void startService(String carName) {
            engineRunning = true;
            mainHandler.post(() -> startRoarServiceInternal(carName));
        }

        @JavascriptInterface
        public void stopService() {
            engineRunning = false;
            mainHandler.post(() -> stopRoarServiceInternal());
        }

        @JavascriptInterface
        public void setAutoStop(boolean enabled) {
            autoStopOnDisconnect = enabled;
        }

        @JavascriptInterface
        public void ready(boolean autoStop) {
            autoStopOnDisconnect = autoStop;
            mainHandler.post(() -> checkAndNotifyAudioRoute(true));
        }

        @JavascriptInterface
        public boolean hasLocationPermission() {
            return hasLocationPermissionInternal();
        }

        @JavascriptInterface
        public void requestLocationPermission() {
            mainHandler.post(() -> requestLocationPermissionInternal());
        }

        @JavascriptInterface
        public String getOtaInfo() {
            String otaVer = OtaUpdater.getCurrentOtaVersion(MainActivity.this);
            return String.format(
                    Locale.US,
                    "{\"nativeVersion\":\"%s\",\"otaVersion\":\"%s\",\"platform\":\"android\"}",
                    escapeJs(OtaUpdater.BUILT_NATIVE_VERSION),
                    escapeJs(otaVer)
            );
        }

        @JavascriptInterface
        public void confirmOtaReady() {
            OtaUpdater.confirmReady(MainActivity.this);
        }

        @JavascriptInterface
        public void applyOtaUpdate(String bundleUrl, String version, String sha256) {
            OtaUpdater.downloadAndInstall(MainActivity.this, bundleUrl, version, sha256, new OtaUpdater.Callback() {
                @Override
                public void onProgress(String stage, int percent) {
                    String js = String.format(
                            Locale.US,
                            "window.__onOtaEvent&&window.__onOtaEvent({type:'progress',stage:'%s',percent:%d});",
                            escapeJs(stage),
                            percent
                    );
                    evalJs(js);
                }

                @Override
                public void onSuccess(String ver, String dirPath) {
                    mainHandler.post(() -> {
                        if (getBridge() != null) {
                            WebView wv = getBridge().getWebView();
                            if (wv != null) {
                                wv.clearCache(true);
                            }
                            getBridge().setServerBasePath(dirPath);
                        }
                    });
                }

                @Override
                public void onError(String message) {
                    String js = String.format(
                            Locale.US,
                            "window.__onOtaEvent&&window.__onOtaEvent({type:'error',message:'%s'});",
                            escapeJs(message)
                    );
                    evalJs(js);
                }
            });
        }

        @JavascriptInterface
        public boolean copyText(String text) {
            if (text == null) return false;
            try {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) {
                    cm.setPrimaryClip(ClipData.newPlainText("BimmerRoarLog", text));
                    return true;
                }
            } catch (Throwable ignored) {
            }
            return false;
        }

        @JavascriptInterface
        public boolean shareCsv(String filename, String text) {
            if (text == null) return false;
            String safeName = (filename != null && !filename.trim().isEmpty()) ? filename.trim() : "BimmerRoar_log.csv";
            mainHandler.post(() -> {
                try {
                    File outFile = new File(getCacheDir(), safeName);
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        fos.write(text.getBytes(StandardCharsets.UTF_8));
                    }
                    Uri uri = FileProvider.getUriForFile(MainActivity.this, getPackageName() + ".fileprovider", outFile);
                    Intent sendIntent = new Intent(Intent.ACTION_SEND);
                    sendIntent.setType("text/csv");
                    sendIntent.putExtra(Intent.EXTRA_STREAM, uri);
                    sendIntent.putExtra(Intent.EXTRA_SUBJECT, safeName);
                    sendIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    startActivity(Intent.createChooser(sendIntent, "分享实车黑匣子日志到微信"));
                } catch (Throwable ignored) {
                }
            });
            return true;
        }
    }
}
