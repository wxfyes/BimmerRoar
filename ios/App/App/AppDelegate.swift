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

    private func configureCarPlayAudioSession() {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(
                .playback,
                mode: .default,
                options: [.mixWithOthers, .allowBluetoothA2DP]
            )
            try session.setActive(true)
        } catch {
            print("BimmerRoar AVAudioSession config error: \(error)")
        }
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
        configureNativeLocation()
        UIApplication.shared.isIdleTimerDisabled = true
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
        // 保持音频会话与定位活跃
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        isInBackground = true
        configureCarPlayAudioSession()
        locationManager.startUpdatingLocation()
        startBackgroundTicker()
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        isInBackground = false
        stopBackgroundTicker()
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        isInBackground = false
        stopBackgroundTicker()
        configureCarPlayAudioSession()
        locationManager.startUpdatingLocation()
    }

    func applicationWillTerminate(_ application: UIApplication) {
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
