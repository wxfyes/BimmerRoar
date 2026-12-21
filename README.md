# BimmerRoar · 宝马 i3 物理建模模拟声浪驾驶舱

专为纯电动车（首发面向 22 款宝马 i3 eDrive35L）打造的 **Web PWA + iOS + Android** 三端合一模拟引擎声浪应用。

## 核心特性
- **纯物理建模音频内核 (`AudioWorklet`)**：独立音频线程按 720° 四冲程曲轴转角逐缸点火脉冲合成 + 高温排气声速 (`480 m/s`) 阻尼梳状滤波 + 160 阶谐波垫底 + 程序化排气管卷积混响 + 涡轮/泄压阀/起动马达/收油回火放炮 + 防破音限幅。
- **8 款精调车型预设**：BMW M4 (S58)、BMW M5 CS (S63 V8)、Porsche 911 GT3 (9000转)、Audi R8 V10、Mercedes-AMG GT、Nissan GT-R R35、VW Golf GTI (DSG 放炮)、Ford Mustang GT。
- **虚拟变速箱与 50Hz GPS + 惯导融合**：舒适 / 运动 / 赛道三套换挡曲线、升档断油、降档自动补油、红线断油限转，并支持融合手机 60Hz 加速度计缩短 GPS 起步延迟；内置蓝牙 OBD-II (`ELM327`) 可插拔扩展接口。
- **iPhone / Android 双端适配**：支持 `AudioSession.type = 'ambient'` 混音（不打断 CarPlay 导航和音乐）、屏幕常亮 WakeLock、离线 PWA 缓存及 Capacitor 原生工程。

## 快速运行与打包

```bash
# 本地开发预览（手机与电脑同局域网可打开测试）
npm run dev

# 构建生产包并同步至 Android / iOS 原生工程
npm run cap:sync

# 本地构建 Android Debug APK
cd android && ./gradlew assembleDebug
# 输出路径：android/app/build/outputs/apk/debug/app-debug.apk

# 打开 Xcode 编译 iOS（需 macOS 环境或配置 GitHub Actions 云端打包）
npm run cap:ios
```
