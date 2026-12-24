package com.bimmer.roar;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

/**
 * 安卓锁屏/后台保活前台服务：
 * 1. 持有 PARTIAL_WAKE_LOCK + 前台通知，防止锁屏或切高德导航后系统冻结音频与 GPS
 * 2. 原生 LocationManager 持续推流给前端 __onNativeLocation（锁屏不断定位）
 * 3. 原生 SensorManager（线性加速度 + 陀螺仪）推流给前端 __onNativeMotion（硬件重力剥离）
 * 4. 后台 50Hz 心跳驱动前端 __bimmerNativeTick（防止息屏冻结 requestAnimationFrame）
 */
public class RoarForegroundService extends Service implements LocationListener, SensorEventListener {
    public static final String ACTION_START = "com.bimmer.roar.ACTION_START";
    public static final String ACTION_STOP = "com.bimmer.roar.ACTION_STOP";
    public static final String EXTRA_CAR_NAME = "car_name";

    private static final String CHANNEL_ID = "bimmer_roar_engine";
    private static final int NOTIFICATION_ID = 202601;

    private PowerManager.WakeLock wakeLock;
    private LocationManager locationManager;
    private SensorManager sensorManager;
    private boolean gpsRegistered = false;
    private boolean sensorsRegistered = false;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private boolean tickRunning = false;
    private long lastTickMs = 0L;

    private float latestHorizAccel = 0f;
    private float latestYawRate = 0f;
    private long lastMotionPushMs = 0L;

    private final Runnable bgTickRunnable = new Runnable() {
        @Override
        public void run() {
            if (!tickRunning) return;
            long now = SystemClock.elapsedRealtime();
            if (lastTickMs == 0L) lastTickMs = now;
            float dt = Math.min(0.08f, Math.max(0.005f, (now - lastTickMs) / 1000f));
            lastTickMs = now;

            // 仅在 App 处于后台/锁屏时由原生 50Hz 接管步进；前台由 WebView rAF 自然驱动避免双倍步进
            if (!MainActivity.isActivityInForeground()) {
                MainActivity.dispatchNativeTick(dt);
            }
            mainHandler.postDelayed(this, 20L);
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        createNotificationChannel();
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "BimmerRoar::EngineWakeLock");
            wakeLock.setReferenceCounted(false);
        }
        locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        sensorManager = (SensorManager) getSystemService(Context.SENSOR_SERVICE);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }

        String carName = (intent != null && intent.getStringExtra(EXTRA_CAR_NAME) != null)
                ? intent.getStringExtra(EXTRA_CAR_NAME)
                : "BimmerRoar";

        Notification notification = buildNotification(carName);
        boolean hasLocPerm = hasLocationPermission();

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                int fgsType = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK;
                if (hasLocPerm) {
                    fgsType |= ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION;
                }
                startForeground(NOTIFICATION_ID, notification, fgsType);
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                int fgsType = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK;
                if (hasLocPerm) {
                    fgsType |= ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION;
                }
                startForeground(NOTIFICATION_ID, notification, fgsType);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (Throwable ignored) {
            // 兜底保护：任何极端 ROM 限制下退回纯媒体前台服务不闪退
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
                } else {
                    startForeground(NOTIFICATION_ID, notification);
                }
            } catch (Throwable ignored2) {
            }
        }

        if (wakeLock != null && !wakeLock.isHeld()) {
            try {
                wakeLock.acquire(8 * 60 * 60 * 1000L); // 最长 8 小时兜底防泄露
            } catch (Throwable ignored) {
            }
        }

        if (hasLocPerm) {
            startLocationUpdates();
        }
        startMotionSensors();
        startBgTick();

        return START_STICKY;
    }

    private boolean hasLocationPermission() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION)
                == PackageManager.PERMISSION_GRANTED
                || ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
    }

    private void startLocationUpdates() {
        if (gpsRegistered || locationManager == null) return;
        try {
            if (locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                locationManager.requestLocationUpdates(
                        LocationManager.GPS_PROVIDER, 400L, 0f, this, Looper.getMainLooper());
                gpsRegistered = true;
            }
            if (locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                locationManager.requestLocationUpdates(
                        LocationManager.NETWORK_PROVIDER, 1500L, 0f, this, Looper.getMainLooper());
                gpsRegistered = true;
            }
        } catch (SecurityException | IllegalArgumentException ignored) {
        }
    }

    private void stopLocationUpdates() {
        if (!gpsRegistered || locationManager == null) return;
        try {
            locationManager.removeUpdates(this);
        } catch (Throwable ignored) {
        }
        gpsRegistered = false;
    }

    private void startMotionSensors() {
        if (sensorsRegistered || sensorManager == null) return;
        try {
            Sensor linAcc = sensorManager.getDefaultSensor(Sensor.TYPE_LINEAR_ACCELERATION);
            if (linAcc != null) {
                sensorManager.registerListener(this, linAcc, SensorManager.SENSOR_DELAY_GAME);
                sensorsRegistered = true;
            }
            Sensor gyro = sensorManager.getDefaultSensor(Sensor.TYPE_GYROSCOPE);
            if (gyro != null) {
                sensorManager.registerListener(this, gyro, SensorManager.SENSOR_DELAY_GAME);
                sensorsRegistered = true;
            }
        } catch (Throwable ignored) {
        }
    }

    private void stopMotionSensors() {
        if (!sensorsRegistered || sensorManager == null) return;
        try {
            sensorManager.unregisterListener(this);
        } catch (Throwable ignored) {
        }
        sensorsRegistered = false;
    }

    private void startBgTick() {
        if (tickRunning) return;
        tickRunning = true;
        lastTickMs = SystemClock.elapsedRealtime();
        mainHandler.postDelayed(bgTickRunnable, 20L);
    }

    private void stopBgTick() {
        tickRunning = false;
        mainHandler.removeCallbacks(bgTickRunnable);
    }

    @Override
    public void onLocationChanged(Location loc) {
        if (loc == null) return;
        double speed = loc.hasSpeed() ? loc.getSpeed() : -1.0;
        double acc = loc.hasAccuracy() ? loc.getAccuracy() : 15.0;
        long ts = loc.getTime() > 0 ? loc.getTime() : System.currentTimeMillis();
        MainActivity.dispatchNativeLocation(loc.getLatitude(), loc.getLongitude(), speed, acc, ts);
    }

    @Override
    public void onStatusChanged(String provider, int status, Bundle extras) {}

    @Override
    public void onProviderEnabled(String provider) {}

    @Override
    public void onProviderDisabled(String provider) {}

    @Override
    public void onSensorChanged(SensorEvent event) {
        if (event == null || event.sensor == null || event.values == null || event.values.length < 3) return;
        int type = event.sensor.getType();
        if (type == Sensor.TYPE_LINEAR_ACCELERATION) {
            // 硬件线性加速度已剥离重力；取三轴平面主加速度并过滤小颠簸
            float ax = event.values[0];
            float ay = event.values[1];
            float az = event.values[2];
            float mag = (float) Math.sqrt(ax * ax + ay * ay + az * az);
            float clean = mag > 0.35f ? Math.min(7.5f, mag - 0.35f) : 0f;
            float alpha = clean > latestHorizAccel ? 0.38f : 0.16f;
            latestHorizAccel = latestHorizAccel * (1f - alpha) + clean * alpha;
        } else if (type == Sensor.TYPE_GYROSCOPE) {
            float gz = Math.abs(event.values[2]);
            float gx = Math.abs(event.values[0]);
            float gy = Math.abs(event.values[1]);
            // 无论手机竖放还是横放支架，取绕车身垂直轴的最大角速度判断转弯
            float yaw = Math.max(gz, Math.max(gx, gy) * 0.65f);
            latestYawRate = latestYawRate * 0.72f + yaw * 0.28f;
        }

        long now = SystemClock.elapsedRealtime();
        if (now - lastMotionPushMs >= 30L) {
            lastMotionPushMs = now;
            MainActivity.dispatchNativeMotion(latestHorizAccel, latestYawRate);
        }
    }

    @Override
    public void onAccuracyChanged(Sensor sensor, int accuracy) {}

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    "BimmerRoar 声浪后台运行",
                    NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("保持息屏及切换导航时模拟声浪与 GPS 持续运行");
            channel.setShowBadge(false);
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) {
                nm.createNotificationChannel(channel);
            }
        }
    }

    private Notification buildNotification(String carName) {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            piFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent pendingIntent = PendingIntent.getActivity(this, 0, openIntent, piFlags);

        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setContentTitle("BimmerRoar · " + carName)
                .setContentText("声浪与 GPS 后台保活运行中（锁屏不断音）")
                .setSmallIcon(R.mipmap.ic_launcher)
                .setOngoing(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setContentIntent(pendingIntent)
                .build();
    }

    @Override
    public void onDestroy() {
        stopBgTick();
        stopLocationUpdates();
        stopMotionSensors();
        if (wakeLock != null && wakeLock.isHeld()) {
            try {
                wakeLock.release();
            } catch (Throwable ignored) {
            }
        }
        try {
            stopForeground(true);
        } catch (Throwable ignored) {
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
