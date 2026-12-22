import UIKit
import AVFoundation
import CoreLocation
import Capacitor

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate, CLLocationManagerDelegate {

    var window: UIWindow?
    private let locationManager = CLLocationManager()
    private var bgTickTimer: DispatchSourceTimer?
    private var isInBackground = false
    private var pendingResumeWork: DispatchWorkItem?
    private var lastAutoResumeTime: TimeInterval = 0
    private var rapidInterruptCount: Int = 0

    private func configureCarPlayAudioSession(activate: Bool = true) {
        let session = AVAudioSession.sharedInstance()
        do {
            // 始终使用 .playback + .mixWithOthers：
            // 既支持锁屏/后台/无线 CarPlay 发声，又绝不顶停汽水音乐与高德导航
            try session.setCategory(
                .playback,
                mode: .default,
                options: [.mixWithOthers, .allowBluetoothA2DP]
            )
            if activate {
                try session.setActive(true)
            }
        } catch {
            print("BimmerRoar AVAudioSession config error: \(error)")
        }
    }

    private func registerAudioObservers() {
        let nc = NotificationCenter.default
        nc.addObserver(
            self,
            selector: #selector(handleAudioInterruption(_:)),
            name: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance()
        )
        nc.addObserver(
            self,
            selector: #selector(handleAudioRouteChange(_:)),
            name: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance()
        )
        nc.addObserver(
            self,
            selector: #selector(handleMediaServicesReset(_:)),
            name: AVAudioSession.mediaServicesWereResetNotification,
            object: AVAudioSession.sharedInstance()
        )
    }

    private func scheduleMixResume(delay: TimeInterval) {
        pendingResumeWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.configureCarPlayAudioSession(activate: true)
            self.evalInWebView("window.__bimmerAudioResume && window.__bimmerAudioResume();")
        }
        pendingResumeWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    @objc private func handleAudioInterruption(_ notification: Notification) {
        guard let info = notification.userInfo,
              let typeRaw = info[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else {
            return
        }

        let now = Date().timeIntervalSince1970

        if type == .began {
            // 汽水音乐/网易云等音乐 App 开始播放时会触发 .began 且不会发 .ended；
            // 延迟 0.65s 以纯 .mixWithOthers 模式无感拉回声浪，与音乐叠加共存（绝不暂停音乐）。
            // 若短时间内被连续强行打断（如接听电话），自动退避避免反复抢焦点。
            if now - lastAutoResumeTime < 2.2 {
                rapidInterruptCount += 1
            } else {
                rapidInterruptCount = 0
            }
            if rapidInterruptCount >= 2 {
                return
            }
            lastAutoResumeTime = now
            scheduleMixResume(delay: 0.65)
        } else if type == .ended {
            rapidInterruptCount = 0
            scheduleMixResume(delay: 0.25)
        }
    }

    @objc private func handleAudioRouteChange(_ notification: Notification) {
        // 连接/切换无线 CarPlay、蓝牙车载音响时重新确保混音会话活跃
        rapidInterruptCount = 0
        scheduleMixResume(delay: 0.4)
    }

    @objc private func handleMediaServicesReset(_ notification: Notification) {
        rapidInterruptCount = 0
        scheduleMixResume(delay: 0.5)
    }

    private func configureNativeLocation() {
        locationManager.delegate = self
        locationManager.desiredAccuracy = kCLLocationAccuracyBestForNavigation
        locationManager.distanceFilter = kCLDistanceFilterNone
        locationManager.pausesLocationUpdatesAutomatically = false
        locationManager.allowsBackgroundLocationUpdates = true
        locationManager.showsBackgroundLocationIndicator = true
        locationManager.requestAlwaysAuthorization()
        locationManager.startUpdatingLocation()
    }

    private func evalInWebView(_ js: String) {
        DispatchQueue.main.async { [weak self] in
            guard let rootVC = self?.window?.rootViewController as? CAPBridgeViewController,
                  let webView = rootVC.webView else { return }
            webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    /** 锁屏/进入后台后由原生 DispatchSourceTimer 接管 20Hz 引擎步进，打破 WKWebView 冻结 setInterval 的限制 */
    private func startBackgroundTicker() {
        stopBackgroundTicker()
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInteractive))
        timer.schedule(deadline: .now() + 0.05, repeating: 0.05)
        timer.setEventHandler { [weak self] in
            self?.evalInWebView("window.__bimmerNativeTick && window.__bimmerNativeTick(0.05);")
        }
        timer.resume()
        bgTickTimer = timer
    }

    private func stopBackgroundTicker() {
        bgTickTimer?.cancel()
        bgTickTimer = nil
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let loc = locations.last else { return }
        let ts = Int64(loc.timestamp.timeIntervalSince1970 * 1000.0)
        let js = String(
            format: "window.__onNativeLocation && window.__onNativeLocation({lat:%.7f,lon:%.7f,speed:%.4f,accuracy:%.2f,timestamp:%lld});",
            loc.coordinate.latitude,
            loc.coordinate.longitude,
            loc.speed,
            max(0, loc.horizontalAccuracy),
            ts
        )
        evalInWebView(js)
        // 后台收到新 GPS 帧时立即推进一次物理与音频参数
        if isInBackground {
            evalInWebView("window.__bimmerNativeTick && window.__bimmerNativeTick(0.05);")
        }
    }

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        let status = manager.authorizationStatus
        if status == .authorizedAlways || status == .authorizedWhenInUse {
            manager.startUpdatingLocation()
        }
    }

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        configureCarPlayAudioSession()
        registerAudioObservers()
        configureNativeLocation()
        UIApplication.shared.isIdleTimerDisabled = true
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
        // 保持音频会话与定位活跃
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        isInBackground = true
        configureCarPlayAudioSession(activate: true)
        locationManager.startUpdatingLocation()
        startBackgroundTicker()
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        isInBackground = false
        rapidInterruptCount = 0
        stopBackgroundTicker()
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        isInBackground = false
        rapidInterruptCount = 0
        stopBackgroundTicker()
        configureCarPlayAudioSession(activate: true)
        evalInWebView("window.__bimmerAudioResume && window.__bimmerAudioResume();")
        locationManager.startUpdatingLocation()
    }

    func applicationWillTerminate(_ application: UIApplication) {
        pendingResumeWork?.cancel()
        NotificationCenter.default.removeObserver(self)
        stopBackgroundTicker()
        locationManager.stopUpdatingLocation()
    }

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        return ApplicationDelegateProxy.shared.application(application, continue: userActivity, restorationHandler: restorationHandler)
    }
}
