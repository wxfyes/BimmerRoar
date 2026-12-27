import UIKit
import AVFoundation
import CoreLocation
import CoreMotion
import CryptoKit
import WebKit
import Capacitor

/// 弱引用代理，防止 WKUserContentController 强持有 AppDelegate 导致循环引用
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var delegate: WKScriptMessageHandler?
    init(delegate: WKScriptMessageHandler) {
        self.delegate = delegate
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        delegate?.userContentController(userContentController, didReceive: message)
    }
}

/// 自定义根桥接控制器：第 0 毫秒直接以已校验 OTA 目录启动，并在 loadWebView 前同步挂好原生桥，杜绝闪回老包与 confirmReady 竞态
@objc(BimmerBridgeViewController)
class BimmerBridgeViewController: CAPBridgeViewController {
    override func instanceDescriptor() -> InstanceDescriptor {
        let descriptor = super.instanceDescriptor()
        if let otaDir = BimmerOtaUpdater.resolveStartupBasePath() {
            descriptor.appLocation = URL(fileURLWithPath: otaDir, isDirectory: true)
        }
        return descriptor
    }

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        if let appDelegate = UIApplication.shared.delegate as? AppDelegate {
            appDelegate.attachWebViewBridge(to: self)
        }
    }
}

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate, CLLocationManagerDelegate, WKScriptMessageHandler {

    var window: UIWindow?
    private let locationManager = CLLocationManager()
    private let motionManager = CMMotionManager()
    private let motionQueue: OperationQueue = {
        let q = OperationQueue()
        q.name = "com.bimmer.roar.motion"
        q.maxConcurrentOperationCount = 1
        q.qualityOfService = .userInteractive
        return q
    }()
    private var lastMotionPushTime: TimeInterval = 0
    private var smoothHorizAccel: Double = 0
    private var smoothHx: Double = 0
    private var smoothHy: Double = 0
    private var smoothHz: Double = 0
    private var smoothYawRate: Double = 0
    private var bgTickTimer: DispatchSourceTimer?
    private var isInBackground = false
    private var isBgTickInFlight = false
    private var bgTickStartTime: TimeInterval = 0

    private var pendingResumeWork: DispatchWorkItem?
    private var lastAutoResumeTime: TimeInterval = 0
    private var rapidInterruptCount: Int = 0

    // WKWebView 原生音频桥接状态
    private let bridgeMessageName = "bimmerNative"
    private weak var attachedWebView: WKWebView?

    // CarPlay 路由监测状态（零 Entitlement，无线/有线 CarPlay 全支持）
    private var isCarPlayConnected = false
    private var currentCarPlayPortName = ""
    private var pendingCarPlayWork: DispatchWorkItem?
    private var autoStopOnDisconnectEnabled = true

    // MARK: - AVAudioSession 配置（.playback + .mixWithOthers；严禁传 .allowBluetoothA2DP 否则 .playback 下会抛 OSStatus -50 失败！）
    private func configureCarPlayAudioSession(activate: Bool = true) {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(
                .playback,
                mode: .default,
                options: [.mixWithOthers]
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
            NativeRoarEngine.shared.ensureRunningIfActive()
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
            // 延迟 0.55s 以纯 .mixWithOthers 模式无感拉回原生 AVAudioEngine，与音乐完美叠加共存。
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
            scheduleMixResume(delay: 0.55)
        } else if type == .ended {
            rapidInterruptCount = 0
            scheduleMixResume(delay: 0.25)
        }
    }

    @objc private func handleAudioRouteChange(_ notification: Notification) {
        let reasonRaw = (notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) ?? 0
        let reason = AVAudioSession.RouteChangeReason(rawValue: reasonRaw)
        let status = inspectCurrentCarPlayRoute()

        // 若是外接车载设备断开（.oldDeviceUnavailable）且掉回手机内置扬声器，绝不再去拉活引擎，直接走断开自动熄火！
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        let fellBackToBuiltIn = outputs.allSatisfy { $0.portType == .builtInSpeaker || $0.portType == .builtInReceiver }
        if reason == .oldDeviceUnavailable && fellBackToBuiltIn && !status.connected {
            triggerCarPlayDisconnectAutoStop(status: status)
            return
        }

        // 连接/切换无线 CarPlay、蓝牙车载音响时重新确保混音会话与原生引擎活跃
        rapidInterruptCount = 0
        if status.connected {
            scheduleMixResume(delay: 0.35)
        }
        checkCarPlayRouteChange(isInitial: false)
    }

    private func triggerCarPlayDisconnectAutoStop(status: (connected: Bool, portName: String, portType: String, currentOutput: String)) {
        pendingCarPlayWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            let confirmed = self.inspectCurrentCarPlayRoute()
            let curOutputs = AVAudioSession.sharedInstance().currentRoute.outputs
            let stillBuiltIn = curOutputs.allSatisfy { $0.portType == .builtInSpeaker || $0.portType == .builtInReceiver }
            if !confirmed.connected && (stillBuiltIn || self.isCarPlayConnected) {
                self.isCarPlayConnected = false
                self.currentCarPlayPortName = ""
                // 原生层直接强制熄火静音，彻底杜绝锁屏后台在裤兜里继续怠速！
                if self.autoStopOnDisconnectEnabled {
                    self.pendingResumeWork?.cancel()
                    NativeRoarEngine.shared.stop()
                }
                self.notifyCarPlayStateToWeb(
                    connected: false,
                    portName: "",
                    portType: confirmed.portType,
                    currentOutput: confirmed.currentOutput,
                    isInitial: false
                )
            }
        }
        pendingCarPlayWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.2, execute: work)
    }

    @objc private func handleMediaServicesReset(_ notification: Notification) {
        rapidInterruptCount = 0
        configureCarPlayAudioSession(activate: true)
        NativeRoarEngine.shared.handleMediaServicesReset()
        scheduleMixResume(delay: 0.5)
    }

    // MARK: - CarPlay 无线/有线 & 宝马车机音频路由检测
    private func inspectCurrentCarPlayRoute() -> (connected: Bool, portName: String, portType: String, currentOutput: String) {
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        let carKeywords = ["carplay", "bmw", "mini", "idrive", "i3", "my bmw", "car ", " car", "car-", "auto", "宝马", "车载", "车机", "无线", "benz", "mercedes", "audi", "porsche"]
        let nonCarAirPlay = ["homepod", "apple tv", "appletv", "macbook", "imac", "sonos"]

        var firstDesc = "扬声器"
        if let first = outputs.first {
            let pType = first.portType.rawValue
            let pName = first.portName.isEmpty ? pType : first.portName
            firstDesc = "\(pName) (\(pType))"
        }

        for out in outputs {
            let pType = out.portType
            let name = out.portName.isEmpty ? pType.rawValue : out.portName
            let lower = name.lowercased()

            // 1. 标准有线 / 无线 CarPlay 音频端口
            if pType == .carAudio {
                return (true, name, pType.rawValue, "\(name) (\(pType.rawValue))")
            }

            // 2. 宝马等车型无线 CarPlay 常走 Wi-Fi AirPlay 音频流（排除客厅 HomePod / Apple TV）
            if pType == .airPlay {
                let isHomeDevice = nonCarAirPlay.contains { lower.contains($0) }
                if !isHomeDevice {
                    return (true, name, pType.rawValue, "\(name) (\(pType.rawValue))")
                }
            }

            // 3. 蓝牙车载（含部分无线 CarPlay 蓝牙通道 / 宝马车机直连）
            if pType == .bluetoothA2DP || pType == .bluetoothHFP || pType == .bluetoothLE {
                if carKeywords.contains(where: { lower.contains($0) }) {
                    return (true, name, pType.rawValue, "\(name) (\(pType.rawValue))")
                }
            }
        }

        // 4. CarPlay 屏幕兜底检测：无线 CarPlay 刚握手打开 App 时，音频路由可能慢 1~3 秒切换，但外接 CarPlay 屏幕已就绪
        let hasCarScreen = UIScreen.screens.count > 1
        if hasCarScreen {
            return (true, "CarPlay", "carScreen", firstDesc)
        }

        return (false, "", outputs.first?.portType.rawValue ?? "", firstDesc)
    }

    private func checkCarPlayRouteChange(isInitial: Bool) {
        let status = inspectCurrentCarPlayRoute()

        if isInitial {
            isCarPlayConnected = status.connected
            currentCarPlayPortName = status.portName
            notifyCarPlayStateToWeb(
                connected: status.connected,
                portName: status.portName,
                portType: status.portType,
                currentOutput: status.currentOutput,
                isInitial: true
            )
            return
        }

        pendingCarPlayWork?.cancel()
        if status.connected {
            let work = DispatchWorkItem { [weak self] in
                guard let self = self else { return }
                let confirmed = self.inspectCurrentCarPlayRoute()
                guard confirmed.connected else { return }
                let changed = !self.isCarPlayConnected || self.currentCarPlayPortName != confirmed.portName
                self.isCarPlayConnected = true
                self.currentCarPlayPortName = confirmed.portName
                self.configureCarPlayAudioSession(activate: true)
                self.locationManager.startUpdatingLocation()
                self.notifyCarPlayStateToWeb(
                    connected: true,
                    portName: confirmed.portName,
                    portType: confirmed.portType,
                    currentOutput: confirmed.currentOutput,
                    isInitial: !changed
                )
            }
            pendingCarPlayWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35, execute: work)
        } else {
            // 更新当前输出设备信息，若原本连着车机则防抖 2.2s 后原生+前端同步强制熄火
            if isCarPlayConnected {
                triggerCarPlayDisconnectAutoStop(status: status)
            } else {
                notifyCarPlayStateToWeb(
                    connected: false,
                    portName: "",
                    portType: status.portType,
                    currentOutput: status.currentOutput,
                    isInitial: true
                )
            }
        }
    }

    private func notifyCarPlayStateToWeb(connected: Bool, portName: String, portType: String, currentOutput: String, isInitial: Bool) {
        let payload: [String: Any] = [
            "connected": connected,
            "portName": portName,
            "portType": portType,
            "currentOutput": currentOutput,
            "isInitial": isInitial
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        evalInWebView("window.__onCarPlayStateChange && window.__onCarPlayStateChange(\(json));")
    }

    // MARK: - WKWebView 桥接绑定与指令分发
    func attachWebViewBridge(to rootVC: CAPBridgeViewController) {
        guard let webView = rootVC.webView else { return }
        if self.attachedWebView === webView { return }

        let ucc = webView.configuration.userContentController
        ucc.removeScriptMessageHandler(forName: self.bridgeMessageName)
        ucc.add(WeakScriptMessageHandler(delegate: self), name: self.bridgeMessageName)
        self.attachedWebView = webView

        webView.evaluateJavaScript("window.__bimmerNativeBridge = true; window.__onNativeBridgeReady && window.__onNativeBridgeReady();", completionHandler: nil)
        self.checkCarPlayRouteChange(isInitial: true)
    }

    private func attachWebViewBridgeIfNeeded() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self,
                  let rootVC = self.window?.rootViewController as? CAPBridgeViewController else { return }
            self.attachWebViewBridge(to: rootVC)
        }
    }

    private func scheduleBridgeAttachmentRetries() {
        for delay in [0.05, 0.25, 0.7, 1.5] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                self?.attachWebViewBridgeIfNeeded()
            }
        }
    }

    private func asDouble(_ val: Any?, _ def: Double) -> Double {
        if let n = val as? NSNumber { return n.doubleValue }
        if let d = val as? Double { return d }
        return def
    }

    private func asInt(_ val: Any?, _ def: Int) -> Int {
        if let n = val as? NSNumber { return n.intValue }
        if let i = val as? Int { return i }
        return def
    }

    private func asBool(_ val: Any?, _ def: Bool) -> Bool {
        if let b = val as? Bool { return b }
        if let n = val as? NSNumber { return n.boolValue }
        return def
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == bridgeMessageName,
              let body = message.body as? [String: Any],
              let cmd = body["cmd"] as? String else { return }

        switch cmd {
        case "ready":
            if body["autoStop"] != nil {
                autoStopOnDisconnectEnabled = asBool(body["autoStop"], true)
            }
            configureCarPlayAudioSession(activate: true)
            checkCarPlayRouteChange(isInitial: true)
            // 无线 CarPlay 音频通道握手常比快捷指令打开 App 晚 1~4 秒，多点补查确保 100% 命中自动点火
            for delay in [1.0, 2.5, 4.5] {
                DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                    guard let self = self else { return }
                    let st = self.inspectCurrentCarPlayRoute()
                    if st.connected {
                        self.isCarPlayConnected = true
                        self.currentCarPlayPortName = st.portName
                        self.notifyCarPlayStateToWeb(
                            connected: true,
                            portName: st.portName,
                            portType: st.portType,
                            currentOutput: st.currentOutput,
                            isInitial: false
                        )
                    }
                }
            }

        case "setAutoCarPlay":
            autoStopOnDisconnectEnabled = asBool(body["enabled"], true)

        case "copyText":
            if let text = body["text"] as? String {
                DispatchQueue.main.async {
                    UIPasteboard.general.string = text
                }
            }

        case "shareCsv":
            if let text = body["text"] as? String {
                let rawName = (body["filename"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let safeName = rawName.isEmpty ? "BimmerRoar_log.csv" : rawName
                DispatchQueue.main.async { [weak self] in
                    let fileUrl = FileManager.default.temporaryDirectory.appendingPathComponent(safeName)
                    do {
                        try text.write(to: fileUrl, atomically: true, encoding: .utf8)
                        guard let rootVC = self?.window?.rootViewController else { return }
                        var topVC = rootVC
                        while let presented = topVC.presentedViewController {
                            topVC = presented
                        }
                        let activityVC = UIActivityViewController(activityItems: [fileUrl], applicationActivities: nil)
                        if let pop = activityVC.popoverPresentationController {
                            pop.sourceView = topVC.view
                            pop.sourceRect = CGRect(x: topVC.view.bounds.midX, y: topVC.view.bounds.midY, width: 1, height: 1)
                            pop.permittedArrowDirections = []
                        }
                        topVC.present(activityVC, animated: true, completion: nil)
                    } catch {
                        UIPasteboard.general.string = text
                    }
                }
            }

        case "start":
            configureCarPlayAudioSession(activate: true)
            NativeRoarEngine.shared.start()
            if let packId = body["packId"] as? String, !packId.isEmpty {
                NativeRoarEngine.shared.loadSamplePack(packId) { [weak self] ok, loadedId in
                    self?.notifySampleStatusToWeb(packId: loadedId ?? packId, ready: ok)
                }
            }

        case "stop":
            NativeRoarEngine.shared.stop()

        case "setPreset":
            let packId = body["packId"] as? String
            if let packId = packId, !packId.isEmpty {
                NativeRoarEngine.shared.loadSamplePack(packId) { [weak self] ok, loadedId in
                    self?.notifySampleStatusToWeb(packId: loadedId ?? packId, ready: ok)
                }
            } else {
                NativeRoarEngine.shared.loadSamplePack(nil)
                notifySampleStatusToWeb(packId: "", ready: false)
            }
            if let comb = body["comb"] as? [String: Any] {
                var spec = CombustionPresetSpec()
                spec.cylinders = asInt(comb["cylinders"], 6)
                if let g = comb["gains"] as? [NSNumber] { spec.gains = g.map { $0.floatValue } }
                if let o = comb["offsets"] as? [NSNumber] { spec.offsets = o.map { $0.floatValue } }
                if let b = comb["banks"] as? [NSNumber] { spec.banks = b.map { $0.intValue } }
                spec.roughness = Float(asDouble(comb["roughness"], 0.24))
                spec.width = Float(asDouble(comb["width"], 1.15))
                spec.maxTau = Float(asDouble(comb["maxTau"], 0.019))
                spec.noise = Float(asDouble(comb["noise"], 0.22))
                spec.crackle = Float(asDouble(comb["crackle"], 0.5))
                spec.direct = Float(asDouble(comb["direct"], 0.44))
                spec.mech = Float(asDouble(comb["mech"], 0.05))
                spec.dieselKnock = Float(asDouble(comb["dieselKnock"], 0.0))
                spec.pipeLen1 = Float(asDouble(comb["pipeLen1"], 2.2))
                spec.pipeFb1 = Float(asDouble(comb["pipeFb1"], 0.52))
                spec.pipeLen2 = Float(asDouble(comb["pipeLen2"], 1.25))
                spec.pipeFb2 = Float(asDouble(comb["pipeFb2"], 0.36))
                spec.bodyFreq = Float(asDouble(comb["bodyFreq"], 118))
                spec.bodyGain = Float(asDouble(comb["bodyGain"], 4.2))
                spec.throatFreq = Float(asDouble(comb["throatFreq"], 235))
                spec.throatGain = Float(asDouble(comb["throatGain"], 3.6))
                spec.halfOrder = Float(asDouble(comb["halfOrder"], 0.35))
                spec.rolloff = Float(asDouble(comb["rolloff"], 1.2))
                NativeRoarEngine.shared.setCombustionPreset(spec)
            }

        case "update":
            var params = NativeAudioFrameParams()
            let modeInt = asInt(body["m"], 0)
            params.mode = NativeRenderMode(rawValue: modeInt) ?? .silence
            params.running = asBool(body["run"], true)
            params.masterVolume = Float(asDouble(body["mv"], 0))
            params.speedBoostGain = Float(asDouble(body["sb"], 1.0))

            params.sampleRpm = Float(asDouble(body["sr"], 800))
            params.sampleLoad = Float(asDouble(body["sl"], 0))
            params.sampleOverrun = asBool(body["so"], false)
            params.sampleLevel = Float(asDouble(body["sv"], 0))
            params.sampleCutoffHz = Float(asDouble(body["sc"], 4000))
            params.sampleLowShelfDb = Float(asDouble(body["sls"], 0))
            params.sampleHighpassHz = Float(asDouble(body["shp"], 78))
            params.samplePresenceDb = Float(asDouble(body["spr"], 1.8))

            params.combRpm = Float(asDouble(body["cr"], 800))
            params.combLoad = Float(asDouble(body["cl"], 0))
            params.combOverrun = asBool(body["co"], false)
            params.combLevel = Float(asDouble(body["cv"], 0))
            params.combCutoffHz = Float(asDouble(body["cc"], 1600))
            params.combSubFreq = Float(asDouble(body["csf"], 65))
            params.combSubGain = Float(asDouble(body["csg"], 0))
            params.combTurboFreq = Float(asDouble(body["ctf"], 2400))
            params.combTurboGain = Float(asDouble(body["ctg"], 0))
            params.combScFreq = Float(asDouble(body["cscf"], 900))
            params.combScGain = Float(asDouble(body["cscg"], 0))
            params.combIntakeGain = Float(asDouble(body["cig"], 0))
            params.combPopsEnabled = asBool(body["cp"], false)
            params.combColdBark = Float(asDouble(body["cb"], 0))
            params.combCruiseCalm = Float(asDouble(body["ccr"], 0))

            params.jetFundHz = Float(asDouble(body["jf"], 60))
            params.jetChordGain = Float(asDouble(body["jcg"], 0))
            params.jetNoiseGain = Float(asDouble(body["jng"], 0))
            params.jetAirGain = Float(asDouble(body["jag"], 0))
            params.jetSubFreq = Float(asDouble(body["jsf"], 60))
            params.jetSubGain = Float(asDouble(body["jsg"], 0))
            params.jetCutoffHz = Float(asDouble(body["jc"], 500))
            params.jetMasterGain = Float(asDouble(body["jm"], 0))
            params.jetRatio0 = Float(asDouble(body["jr0"], 1.0))
            params.jetRatio1 = Float(asDouble(body["jr1"], 1.25))
            params.jetRatio2 = Float(asDouble(body["jr2"], 1.5))
            params.jetRatio3 = Float(asDouble(body["jr3"], 2.0))

            NativeRoarEngine.shared.updateFrame(params)

        case "pop":
            let strength = Float(asDouble(body["strength"], 0.6))
            let rate = Float(asDouble(body["rate"], 1.0))
            NativeRoarEngine.shared.triggerPop(strength: strength, rate: rate)

        case "bov":
            let strength = Float(asDouble(body["strength"], 0.35))
            NativeRoarEngine.shared.triggerBlowOff(strength: strength)

        case "starter":
            let cyl = asInt(body["cylinders"], 6)
            let isTractor = asBool(body["isTractor"], false)
            let gearHz = asDouble(body["gearHz"], 410.0)
            let crankHz = asDouble(body["crankHz"], 7.2)
            let crankSec = asDouble(body["crankSec"], 0.48)
            let starterPackId = body["starterPackId"] as? String
            NativeRoarEngine.shared.playStarter(cylinders: cyl, isTractor: isTractor, gearHz: gearHz, crankHz: crankHz, crankSec: crankSec, starterPackId: starterPackId)

        case "evChime":
            NativeRoarEngine.shared.playEvBootChime()

        case "shiftThump":
            let strength = Float(asDouble(body["strength"], 0.45))
            NativeRoarEngine.shared.playShiftThump(strength: strength)

        case "otaInfo":
            let info = BimmerOtaUpdater.currentInfo()
            if let data = try? JSONSerialization.data(withJSONObject: info),
               let json = String(data: data, encoding: .utf8) {
                evalInWebView("window.__onOtaEvent && window.__onOtaEvent({type:'info',data:\(json)});")
            }

        case "otaConfirmReady":
            BimmerOtaUpdater.confirmReady()

        case "otaApply":
            let urlStr = (body["url"] as? String) ?? ""
            let version = (body["version"] as? String) ?? ""
            let sha256 = (body["sha256"] as? String) ?? ""
            BimmerOtaUpdater.downloadAndInstall(
                bundleUrl: urlStr,
                targetVersion: version,
                expectedSha256: sha256,
                onProgress: { [weak self] stage, pct in
                    self?.evalInWebView("window.__onOtaEvent && window.__onOtaEvent({type:'progress',stage:'\(stage)',percent:\(pct)});")
                },
                onSuccess: { [weak self] _, dirPath in
                    DispatchQueue.main.async {
                        let cacheTypes: Set<String> = [WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache]
                        WKWebsiteDataStore.default().removeData(ofTypes: cacheTypes, modifiedSince: Date(timeIntervalSince1970: 0)) {
                            DispatchQueue.main.async {
                                if let rootVC = self?.window?.rootViewController as? CAPBridgeViewController {
                                    rootVC.setServerBasePath(path: dirPath)
                                }
                            }
                        }
                    }
                },
                onError: { [weak self] msg in
                    let safe = msg.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'")
                    self?.evalInWebView("window.__onOtaEvent && window.__onOtaEvent({type:'error',message:'\(safe)'});")
                }
            )

        default:
            break
        }
    }

    private func notifySampleStatusToWeb(packId: String, ready: Bool) {
        let payload: [String: Any] = ["packId": packId, "ready": ready]
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return }
        evalInWebView("window.__onNativeSampleStatus && window.__onNativeSampleStatus(\(json));")
    }

    // MARK: - 原生 CoreMotion 50Hz 惯导与陀螺仪（锁屏不断流 + 重力垂直投影去颠簸 + 精准转向角速度）
    private func configureNativeMotion() {
        guard motionManager.isDeviceMotionAvailable else { return }
        if motionManager.isDeviceMotionActive { return }
        motionManager.deviceMotionUpdateInterval = 0.02
        motionManager.startDeviceMotionUpdates(using: .xArbitraryZVertical, to: motionQueue) { [weak self] motion, _ in
            guard let self = self, let m = motion else { return }
            let ua = m.userAcceleration
            let g = m.gravity
            let rr = m.rotationRate

            // 沿重力方向投影剥离上下颠簸（过减速带/坑洼），提取 3D 水平加速度向量 (m/s²) 供前端全自动学习车头方向计算带正负号纵向 G 值
            let vert = ua.x * g.x + ua.y * g.y + ua.z * g.z
            let hxMs2 = (ua.x - vert * g.x) * 9.80665
            let hyMs2 = (ua.y - vert * g.y) * 9.80665
            let hzMs2 = (ua.z - vert * g.z) * 9.80665
            let horizMs2 = sqrt(hxMs2 * hxMs2 + hyMs2 * hyMs2 + hzMs2 * hzMs2)

            // 绕重力垂直轴旋转角速度 = 车辆真实水平转弯 Yaw Rate (rad/s)
            let yawRate = abs(rr.x * g.x + rr.y * g.y + rr.z * g.z)

            // 50Hz 低通去抖（起跳灵敏、回落顺滑）
            let alphaV = 0.28
            self.smoothHx += (hxMs2 - self.smoothHx) * alphaV
            self.smoothHy += (hyMs2 - self.smoothHy) * alphaV
            self.smoothHz += (hzMs2 - self.smoothHz) * alphaV
            let alphaA = horizMs2 > self.smoothHorizAccel ? 0.35 : 0.16
            self.smoothHorizAccel += (horizMs2 - self.smoothHorizAccel) * alphaA
            let alphaY = yawRate > self.smoothYawRate ? 0.40 : 0.20
            self.smoothYawRate += (yawRate - self.smoothYawRate) * alphaY

            // 20Hz 节流推给 WebView，极低开销且锁屏不断流
            let now = Date().timeIntervalSince1970
            if now - self.lastMotionPushTime >= 0.05 {
                self.lastMotionPushTime = now
                let js = String(
                    format: "window.__onNativeMotion && window.__onNativeMotion({horiz:%.3f,yaw:%.3f,hx:%.3f,hy:%.3f,hz:%.3f});",
                    min(12.0, self.smoothHorizAccel),
                    min(6.0, self.smoothYawRate),
                    max(-12.0, min(12.0, self.smoothHx)),
                    max(-12.0, min(12.0, self.smoothHy)),
                    max(-12.0, min(12.0, self.smoothHz))
                )
                self.evalInWebView(js)
            }
        }
    }

    // MARK: - 后台定位与锁屏 20Hz 引擎驱动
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

    /** 锁屏/进入后台后由原生 DispatchSourceTimer 接管 20Hz 引擎步进（带防重入保护），驱动原生 AVAudioEngine 实时变调换挡 */
    private func startBackgroundTicker() {
        stopBackgroundTicker()
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInteractive))
        timer.schedule(deadline: .now() + 0.05, repeating: 0.05)
        timer.setEventHandler { [weak self] in
            DispatchQueue.main.async {
                guard let self = self,
                      let rootVC = self.window?.rootViewController as? CAPBridgeViewController,
                      let webView = rootVC.webView else { return }
                let now = Date().timeIntervalSince1970
                if self.isBgTickInFlight && (now - self.bgTickStartTime) < 0.25 {
                    return
                }
                self.isBgTickInFlight = true
                self.bgTickStartTime = now
                webView.evaluateJavaScript("window.__bimmerNativeTick && window.__bimmerNativeTick(0.05);") { [weak self] _, _ in
                    self?.isBgTickInFlight = false
                }
            }
        }
        timer.resume()
        bgTickTimer = timer
    }

    private func stopBackgroundTicker() {
        bgTickTimer?.cancel()
        bgTickTimer = nil
        isBgTickInFlight = false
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

    // MARK: - 生命周期
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        configureCarPlayAudioSession()
        registerAudioObservers()
        configureNativeLocation()
        configureNativeMotion()
        UIApplication.shared.isIdleTimerDisabled = true
        scheduleBridgeAttachmentRetries()
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
        // 即将锁屏/切后台瞬间立刻加固音频会话，防止系统回收
        configureCarPlayAudioSession(activate: true)
        NativeRoarEngine.shared.ensureRunningIfActive()
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        isInBackground = true
        configureCarPlayAudioSession(activate: true)
        NativeRoarEngine.shared.ensureRunningIfActive()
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
        attachWebViewBridgeIfNeeded()
        configureCarPlayAudioSession(activate: true)
        NativeRoarEngine.shared.ensureRunningIfActive()
        evalInWebView("window.__bimmerAudioResume && window.__bimmerAudioResume();")
        locationManager.startUpdatingLocation()
        // 热唤醒场景（App 原本在后台熄火，快捷指令连 CarPlay 后自动打开）：立即+延时补查 CarPlay 路由，确保 100% 自动点火！
        for delay in [0.15, 1.5, 3.5] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                guard let self = self else { return }
                let st = self.inspectCurrentCarPlayRoute()
                if st.connected {
                    let newlyConnected = !self.isCarPlayConnected
                    self.isCarPlayConnected = true
                    self.currentCarPlayPortName = st.portName
                    self.notifyCarPlayStateToWeb(
                        connected: true,
                        portName: st.portName,
                        portType: st.portType,
                        currentOutput: st.currentOutput,
                        isInitial: !newlyConnected
                    )
                }
            }
        }
    }

    func applicationWillTerminate(_ application: UIApplication) {
        pendingResumeWork?.cancel()
        pendingCarPlayWork?.cancel()
        NotificationCenter.default.removeObserver(self)
        stopBackgroundTicker()
        NativeRoarEngine.shared.stop()
        motionManager.stopDeviceMotionUpdates()
        locationManager.stopUpdatingLocation()
    }

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        return ApplicationDelegateProxy.shared.application(application, continue: userActivity, restorationHandler: restorationHandler)
    }
}

// MARK: - iOS URLSession 实时进度下载代理（4 分钟长超时抗弱网 + 真实字节进度条）
private final class OtaProgressDownloader: NSObject, URLSessionDataDelegate {
    private var expectedLength: Int64 = -1
    private var receivedData = Data()
    private var lastPct: Int = 5
    private var statusCode: Int = 200
    private let onProgress: (Int) -> Void
    private let onComplete: (Result<Data, Error>) -> Void
    private var session: URLSession?

    init(onProgress: @escaping (Int) -> Void, onComplete: @escaping (Result<Data, Error>) -> Void) {
        self.onProgress = onProgress
        self.onComplete = onComplete
    }

    func start(url: URL) {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 60
        cfg.timeoutIntervalForResource = 240
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        let s = URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
        self.session = s
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 240)
        req.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        s.dataTask(with: req).resume()
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        if let http = response as? HTTPURLResponse {
            statusCode = http.statusCode
        }
        expectedLength = response.expectedContentLength
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        receivedData.append(data)
        if expectedLength > 0 {
            let pct = 5 + min(70, Int((Int64(receivedData.count) * 70) / expectedLength))
            if pct - lastPct >= 2 {
                lastPct = pct
                onProgress(pct)
            }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        defer {
            session.finishTasksAndInvalidate()
            self.session = nil
        }
        if let error = error {
            onComplete(.failure(error))
            return
        }
        if !(200...299).contains(statusCode) {
            onComplete(.failure(NSError(domain: "BimmerOTA", code: statusCode, userInfo: [NSLocalizedDescriptionKey: "HTTP \(statusCode)"])))
            return
        }
        onComplete(.success(receivedData))
    }
}

// MARK: - iOS 零依赖 OTA 热更新器（BRP1 + RFC1951 raw deflate + CryptoKit SHA-256 + 相对路径持久化 + 防变砖回滚）
private enum BimmerOtaUpdater {
    static let builtNativeVersion = "1.9.5"
    private static var activeDownloader: OtaProgressDownloader?
    private static let keyActiveFolder = "bimmer_ota_active_folder"
    private static let keyLegacyActiveDir = "bimmer_ota_active_dir"
    private static let keyActiveVer = "bimmer_ota_active_ver"
    private static let keyActiveVerified = "bimmer_ota_active_verified"
    private static let keyBootAttempts = "bimmer_ota_boot_attempts"
    private static let keyNativeVer = "bimmer_ota_native_ver"
    private static let maxUnverifiedBootAttempts = 3

    private static var bundlesRoot: URL {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return appSupport.appendingPathComponent("bimmer_ota_bundles", isDirectory: true)
    }

    private static func resolveActiveFolderName() -> String {
        let ud = UserDefaults.standard
        if let folder = ud.string(forKey: keyActiveFolder), !folder.isEmpty {
            return folder
        }
        // 兼容迁移旧版绝对路径
        if let legacyDir = ud.string(forKey: keyLegacyActiveDir), !legacyDir.isEmpty {
            let folder = URL(fileURLWithPath: legacyDir).lastPathComponent
            if !folder.isEmpty {
                ud.set(folder, forKey: keyActiveFolder)
                ud.removeObject(forKey: keyLegacyActiveDir)
                ud.synchronize()
                return folder
            }
        }
        return ""
    }

    static func currentInfo() -> [String: Any] {
        let otaVer = UserDefaults.standard.string(forKey: keyActiveVer) ?? ""
        return [
            "nativeVersion": builtNativeVersion,
            "otaVersion": otaVer,
            "platform": "ios"
        ]
    }

    static func resolveStartupBasePath() -> String? {
        let ud = UserDefaults.standard
        let savedNative = ud.string(forKey: keyNativeVer) ?? ""
        if savedNative != builtNativeVersion {
            clearAllOta()
            return nil
        }

        let activeFolder = resolveActiveFolderName()
        guard !activeFolder.isEmpty else {
            return nil
        }

        let targetDir = bundlesRoot.appendingPathComponent(activeFolder, isDirectory: true)
        let indexUrl = targetDir.appendingPathComponent("index.html")
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: indexUrl.path),
              let size = attrs[.size] as? NSNumber, size.intValue > 64 else {
            clearAllOta()
            return nil
        }

        // 已通过健康确认的版本：永久直接启动，绝不再重置回滚标记
        if ud.bool(forKey: keyActiveVerified) {
            return targetDir.path
        }

        // 尚未确认的新包：允许最多连续尝试 3 次，全部失败才安全回滚到内置底包
        let attempts = ud.integer(forKey: keyBootAttempts)
        if attempts >= maxUnverifiedBootAttempts {
            clearAllOta()
            return nil
        }
        ud.set(attempts + 1, forKey: keyBootAttempts)
        ud.synchronize()
        return targetDir.path
    }

    static func confirmReady() {
        let ud = UserDefaults.standard
        let activeFolder = resolveActiveFolderName()
        guard !activeFolder.isEmpty else { return }

        ud.set(true, forKey: keyActiveVerified)
        ud.set(0, forKey: keyBootAttempts)
        ud.synchronize()

        // 仅按目录名精确比对清理旧版本，彻底杜绝 /var 与 /private/var 路径差异误删当前版本！
        if let items = try? FileManager.default.contentsOfDirectory(at: bundlesRoot, includingPropertiesForKeys: nil) {
            for item in items where item.lastPathComponent != activeFolder {
                try? FileManager.default.removeItem(at: item)
            }
        }
    }

    static func clearAllOta() {
        let ud = UserDefaults.standard
        ud.removeObject(forKey: keyActiveFolder)
        ud.removeObject(forKey: keyLegacyActiveDir)
        ud.removeObject(forKey: keyActiveVer)
        ud.set(false, forKey: keyActiveVerified)
        ud.set(0, forKey: keyBootAttempts)
        ud.set(builtNativeVersion, forKey: keyNativeVer)
        ud.synchronize()
        try? FileManager.default.removeItem(at: bundlesRoot)
    }

    static func downloadAndInstall(
        bundleUrl: String,
        targetVersion: String,
        expectedSha256: String,
        onProgress: @escaping (String, Int) -> Void,
        onSuccess: @escaping (String, String) -> Void,
        onError: @escaping (String) -> Void
    ) {
        guard let url = URL(string: bundleUrl) else {
            onError("更新包地址无效")
            return
        }
        onProgress("downloading", 5)

        let downloader = OtaProgressDownloader(
            onProgress: { pct in
                onProgress("downloading", pct)
            },
            onComplete: { result in
                BimmerOtaUpdater.activeDownloader = nil
                switch result {
                case .failure(let error):
                    onError("下载失败：\(error.localizedDescription)")
                    return
                case .success(let compressed):
                    guard compressed.count >= 16 else {
                        onError("更新包为空或损坏")
                        return
                    }
                    onProgress("downloading", 76)
                    let trimmedSha = expectedSha256.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    if !trimmedSha.isEmpty {
                        let digest = SHA256.hash(data: compressed)
                        let actual = digest.map { String(format: "%02x", $0) }.joined()
                        if actual != trimmedSha {
                            onError("更新包完整性校验失败，请重试")
                            return
                        }
                    }

                    onProgress("extracting", 82)
                    let rawArchive: Data
                    do {
                        rawArchive = try (compressed as NSData).decompressed(using: .zlib) as Data
                    } catch {
                        onError("更新包解压失败，请重试")
                        return
                    }

                    let safeVer = targetVersion.replacingOccurrences(of: "[^a-zA-Z0-9._-]", with: "_", options: .regularExpression)
                    let stamp = Int64(Date().timeIntervalSince1970 * 1000)
                    let folderName = "\(safeVer)_\(stamp)"
                    let targetDir = bundlesRoot.appendingPathComponent(folderName, isDirectory: true)
                    let fm = FileManager.default

                    do {
                        try fm.createDirectory(at: targetDir, withIntermediateDirectories: true)
                        guard rawArchive.count >= 8,
                              rawArchive[0] == 0x42, rawArchive[1] == 0x52, rawArchive[2] == 0x50, rawArchive[3] == 0x31 else {
                            try? fm.removeItem(at: targetDir)
                            onError("更新包格式异常（非 BRP1）")
                            return
                        }
                        let fileCount = readUInt32BE(rawArchive, offset: 4)
                        if fileCount == 0 || fileCount > 5000 {
                            try? fm.removeItem(at: targetDir)
                            onError("更新包文件清单异常")
                            return
                        }

                        var cursor = 8
                        let rootPath = targetDir.standardizedFileURL.path + "/"
                        for _ in 0..<fileCount {
                            guard cursor + 2 <= rawArchive.count else {
                                throw NSError(domain: "BimmerOTA", code: 1)
                            }
                            let pathLen = Int(readUInt16BE(rawArchive, offset: cursor))
                            cursor += 2
                            guard cursor + pathLen + 4 <= rawArchive.count else {
                                throw NSError(domain: "BimmerOTA", code: 2)
                            }
                            let pathSlice = rawArchive.subdata(in: cursor..<(cursor + pathLen))
                            cursor += pathLen
                            guard let relPath = String(data: pathSlice, encoding: .utf8),
                                  !relPath.contains(".."), !relPath.hasPrefix("/"), !relPath.hasPrefix("\\") else {
                                throw NSError(domain: "BimmerOTA", code: 3)
                            }
                            let fileLen = Int(readUInt32BE(rawArchive, offset: cursor))
                            cursor += 4
                            guard fileLen >= 0, cursor + fileLen <= rawArchive.count else {
                                throw NSError(domain: "BimmerOTA", code: 4)
                            }
                            let outFile = targetDir.appendingPathComponent(relPath).standardizedFileURL
                            guard outFile.path.hasPrefix(rootPath) else {
                                throw NSError(domain: "BimmerOTA", code: 5)
                            }
                            try fm.createDirectory(at: outFile.deletingLastPathComponent(), withIntermediateDirectories: true)
                            let fileBytes = rawArchive.subdata(in: cursor..<(cursor + fileLen))
                            cursor += fileLen
                            try fileBytes.write(to: outFile, options: .atomic)
                        }

                        let indexUrl = targetDir.appendingPathComponent("index.html")
                        guard fm.fileExists(atPath: indexUrl.path) else {
                            try? fm.removeItem(at: targetDir)
                            onError("热更包缺少入口页面，已保留当前版本")
                            return
                        }

                        onProgress("applying", 96)
                        let ud = UserDefaults.standard
                        ud.set(folderName, forKey: keyActiveFolder)
                        ud.removeObject(forKey: keyLegacyActiveDir)
                        ud.set(targetVersion, forKey: keyActiveVer)
                        ud.set(false, forKey: keyActiveVerified)
                        ud.set(0, forKey: keyBootAttempts)
                        ud.set(builtNativeVersion, forKey: keyNativeVer)
                        ud.synchronize()

                        onProgress("done", 100)
                        onSuccess(targetVersion, targetDir.path)
                    } catch {
                        try? fm.removeItem(at: targetDir)
                        onError("热更解包异常，已保持当前版本")
                    }
                }
            }
        )
        activeDownloader = downloader
        downloader.start(url: url)
    }

    private static func readUInt16BE(_ data: Data, offset: Int) -> UInt16 {
        return (UInt16(data[offset]) << 8) | UInt16(data[offset + 1])
    }

    private static func readUInt32BE(_ data: Data, offset: Int) -> UInt32 {
        return (UInt32(data[offset]) << 24)
            | (UInt32(data[offset + 1]) << 16)
            | (UInt32(data[offset + 2]) << 8)
            | UInt32(data[offset + 3])
    }
}
