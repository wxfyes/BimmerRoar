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
 * 2. 仅监听纯 GPS_PROVIDER（严禁混入 NETWORK_PROVIDER 基站漂移定位，彻底杜绝坐标串台导致油门乱加！）
 * 3. 原生 SensorManager 结合重力向量垂直投影彻底剥离路面上下颠簸，只推流纯水平加速度与真实转弯角速度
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

    // 单位重力向量（用于剥离路面垂直颠簸，并精确投影出绕重力轴的真实转弯角速度）
    private float gxUnit = 0f;
    private float gyUnit = 1f;
    private float gzUnit = 0f;
    private boolean hasGravity = false;

    private float latestHorizAccel = 0f;
    private float latestHx = 0f;
    private float latestHy = 0f;
    private float latestHz = 0f;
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
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                int fgsType = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK;
                if (hasLocPerm) {
                    fgsType |= ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION;
                }
                startForeground(NOTIFICATION_ID, notification, fgsType);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (Throwable ignored) {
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
                wakeLock.acquire(8 * 60 * 60 * 1000L);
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
        if (locationManager == null) return;
        boolean gpsEnabled = false;
        try {
            gpsEnabled = locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER);
            // 严格仅订阅高精度纯卫星 GPS_PROVIDER，绝不混入基站 NETWORK_PROVIDER，彻底消除坐标跳变导致油门乱加
            if (!gpsRegistered && gpsEnabled) {
                locationManager.requestLocationUpdates(
                        LocationManager.GPS_PROVIDER, 400L, 0f, this, Looper.getMainLooper());
                gpsRegistered = true;
            }
        } catch (SecurityException | IllegalArgumentException ignored) {
        }
        MainActivity.dispatchNativeGpsReady(gpsEnabled);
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
            Sensor gravity = sensorManager.getDefaultSensor(Sensor.TYPE_GRAVITY);
            if (gravity != null) {
                sensorManager.registerListener(this, gravity, SensorManager.SENSOR_DELAY_GAME);
                sensorsRegistered = true;
            }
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
        hasGravity = false;
        latestHorizAccel = 0f;
        latestYawRate = 0f;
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
        // 双重保险：只放行真实卫星 GPS 数据
        if (!LocationManager.GPS_PROVIDER.equals(loc.getProvider())) return;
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

        if (type == Sensor.TYPE_GRAVITY) {
            float gx = event.values[0];
            float gy = event.values[1];
            float gz = event.values[2];
            float len = (float) Math.sqrt(gx * gx + gy * gy + gz * gz);
            if (len > 1.0f) {
                gxUnit = gx / len;
                gyUnit = gy / len;
                gzUnit = gz / len;
                hasGravity = true;
            }
            return;
        }

        if (type == Sensor.TYPE_LINEAR_ACCELERATION) {
            float ax = event.values[0];
            float ay = event.values[1];
            float az = event.values[2];
            float horiz;
            if (hasGravity) {
                // 与 iOS CoreMotion 同源数学：减掉沿重力轴的垂直路面颠簸，保留 3D 纯水平加速度向量
                float vert = ax * gxUnit + ay * gyUnit + az * gzUnit;
                float hx = ax - vert * gxUnit;
                float hy = ay - vert * gyUnit;
                float hz = az - vert * gzUnit;
                latestHx += (Math.max(-12f, Math.min(12f, hx)) - latestHx) * 0.28f;
                latestHy += (Math.max(-12f, Math.min(12f, hy)) - latestHy) * 0.28f;
                latestHz += (Math.max(-12f, Math.min(12f, hz)) - latestHz) * 0.28f;
                horiz = (float) Math.sqrt(hx * hx + hy * hy + hz * hz);
            } else {
                horiz = 0f;
            }
            // 与 iOS 保持一致：先做轻度平滑，原始死区交由前端统一扣除（绝不二次错算）
            float alpha = horiz > latestHorizAccel ? 0.35f : 0.18f;
            latestHorizAccel = latestHorizAccel * (1f - alpha) + Math.min(8.0f, horiz) * alpha;
        } else if (type == Sensor.TYPE_GYROSCOPE) {
            float rx = event.values[0];
            float ry = event.values[1];
            float rz = event.values[2];
            float yaw = hasGravity
                    ? Math.abs(rx * gxUnit + ry * gyUnit + rz * gzUnit)
                    : Math.abs(rz);
            latestYawRate = latestYawRate * 0.72f + yaw * 0.28f;
        }

        long now = SystemClock.elapsedRealtime();
        if (now - lastMotionPushMs >= 50L) {
            lastMotionPushMs = now;
            MainActivity.dispatchNativeMotion(latestHorizAccel, latestYawRate, latestHx, latestHy, latestHz);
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
