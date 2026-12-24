import Foundation
import AVFoundation
import os

// MARK: - 实时安全自旋锁（严格兼容 iOS 14+，堆分配固定地址绝不拷贝）
final class RealtimeLock {
    private let lockPtr: UnsafeMutablePointer<os_unfair_lock>

    init() {
        lockPtr = UnsafeMutablePointer<os_unfair_lock>.allocate(capacity: 1)
        lockPtr.initialize(to: os_unfair_lock())
    }

    deinit {
        lockPtr.deinitialize(count: 1)
        lockPtr.deallocate()
    }

    @inline(__always)
    func lock() {
        os_unfair_lock_lock(lockPtr)
    }

    @inline(__always)
    func tryLock() -> Bool {
        return os_unfair_lock_trylock(lockPtr)
    }

    @inline(__always)
    func unlock() {
        os_unfair_lock_unlock(lockPtr)
    }
}

// MARK: - 标准 Audio EQ Cookbook 2 阶 Biquad 滤波器（与 WebAudio BiquadFilterNode 数学公式 100% 一致）
private struct BiquadFilter {
    var b0: Float = 1
    var b1: Float = 0
    var b2: Float = 0
    var a1: Float = 0
    var a2: Float = 0
    var z1: Float = 0
    var z2: Float = 0

    mutating func reset() {
        z1 = 0
        z2 = 0
    }

    @inline(__always)
    mutating func process(_ x: Float) -> Float {
        let y = b0 * x + z1
        z1 = b1 * x - a1 * y + z2
        z2 = b2 * x - a2 * y
        // 防止非正规数导致 CPU 飙升
        if !z1.isFinite { z1 = 0 }
        if !z2.isFinite { z2 = 0 }
        return y
    }

    mutating func setHighPass(freq: Float, q: Float, sr: Float) {
        let f = max(15.0, min(sr * 0.45, freq))
        let w0 = 2.0 * Float.pi * f / sr
        let cosW = cos(w0)
        let alpha = sin(w0) / (2.0 * max(0.1, q))
        let a0 = 1.0 + alpha
        b0 = ((1.0 + cosW) * 0.5) / a0
        b1 = -(1.0 + cosW) / a0
        b2 = ((1.0 + cosW) * 0.5) / a0
        a1 = (-2.0 * cosW) / a0
        a2 = (1.0 - alpha) / a0
    }

    mutating func setLowPass(freq: Float, q: Float, sr: Float) {
        let f = max(40.0, min(sr * 0.45, freq))
        let w0 = 2.0 * Float.pi * f / sr
        let cosW = cos(w0)
        let alpha = sin(w0) / (2.0 * max(0.1, q))
        let a0 = 1.0 + alpha
        b0 = ((1.0 - cosW) * 0.5) / a0
        b1 = (1.0 - cosW) / a0
        b2 = ((1.0 - cosW) * 0.5) / a0
        a1 = (-2.0 * cosW) / a0
        a2 = (1.0 - alpha) / a0
    }

    mutating func setLowShelf(freq: Float, gainDb: Float, sr: Float) {
        let f = max(25.0, min(sr * 0.45, freq))
        let A = pow(10.0, gainDb / 40.0)
        let w0 = 2.0 * Float.pi * f / sr
        let cosW = cos(w0)
        let sinW = sin(w0)
        let twoSqrtAAlpha = 2.0 * sqrt(A) * (sinW / sqrt(2.0))
        let a0 = (A + 1.0) + (A - 1.0) * cosW + twoSqrtAAlpha
        b0 = (A * ((A + 1.0) - (A - 1.0) * cosW + twoSqrtAAlpha)) / a0
        b1 = (2.0 * A * ((A - 1.0) - (A + 1.0) * cosW)) / a0
        b2 = (A * ((A + 1.0) - (A - 1.0) * cosW - twoSqrtAAlpha)) / a0
        a1 = (-2.0 * ((A - 1.0) + (A + 1.0) * cosW)) / a0
        a2 = ((A + 1.0) + (A - 1.0) * cosW - twoSqrtAAlpha) / a0
    }

    mutating func setPeaking(freq: Float, q: Float, gainDb: Float, sr: Float) {
        let f = max(30.0, min(sr * 0.45, freq))
        let A = pow(10.0, gainDb / 40.0)
        let w0 = 2.0 * Float.pi * f / sr
        let cosW = cos(w0)
        let alpha = sin(w0) / (2.0 * max(0.2, q))
        let a0 = 1.0 + alpha / A
        b0 = (1.0 + alpha * A) / a0
        b1 = (-2.0 * cosW) / a0
        b2 = (1.0 - alpha * A) / a0
        a1 = (-2.0 * cosW) / a0
        a2 = (1.0 - alpha / A) / a0
    }
}

// MARK: - 采样包 JSON 模型
private struct SampleLoopManifestItem: Decodable {
    let file: String
    let rpm: Double
    let layer: String
    let gain: Double?
}

private struct SamplePackManifest: Decodable {
    let version: Int?
    let name: String?
    let loops: [SampleLoopManifestItem]
}

private struct PopsManifest: Decodable {
    let files: [String]?
}

// MARK: - 只读采样层内存缓冲
final class SampleLayerData {
    let rpm: Double
    let logRpm: Double
    let baseGain: Float
    let sampleRate: Double
    let samples: [Float]
    let frameCount: Int

    init(rpm: Double, baseGain: Float, sampleRate: Double, samples: [Float]) {
        self.rpm = max(100.0, rpm)
        self.logRpm = log(max(100.0, rpm))
        self.baseGain = baseGain
        self.sampleRate = sampleRate
        self.samples = samples
        self.frameCount = samples.count
    }
}

final class LoadedSamplePack {
    let packId: String
    let isI3Ev: Bool
    let onLayers: [SampleLayerData]
    let offLayers: [SampleLayerData]

    init(packId: String, onLayers: [SampleLayerData], offLayers: [SampleLayerData]) {
        self.packId = packId
        self.isI3Ev = (packId == "i3_iconic")
        self.onLayers = onLayers
        self.offLayers = offLayers
    }
}

// MARK: - 渲染模式与实时参数快照
enum NativeRenderMode: Int {
    case silence = 0
    case sample = 1
    case combustion = 2
    case evJet = 3
}

struct NativeAudioFrameParams {
    var mode: NativeRenderMode = .silence
    var running: Bool = false
    var masterVolume: Float = 0.0
    var speedBoostGain: Float = 1.0

    // Sample 模式参数
    var sampleRpm: Float = 800
    var sampleLoad: Float = 0
    var sampleOverrun: Bool = false
    var sampleLevel: Float = 0
    var sampleCutoffHz: Float = 4000
    var sampleLowShelfDb: Float = 0
    var sampleHighpassHz: Float = 78
    var samplePresenceDb: Float = 1.8

    // Combustion 物理逐缸模式参数
    var combRpm: Float = 800
    var combLoad: Float = 0
    var combOverrun: Bool = false
    var combLevel: Float = 0
    var combCutoffHz: Float = 1600
    var combSubFreq: Float = 65
    var combSubGain: Float = 0
    var combTurboFreq: Float = 2400
    var combTurboGain: Float = 0
    var combScFreq: Float = 900
    var combScGain: Float = 0
    var combIntakeGain: Float = 0
    var combPopsEnabled: Bool = false

    // EV-Jet 纯电科幻宽体机起飞模式参数
    var jetFundHz: Float = 60
    var jetChordGain: Float = 0
    var jetNoiseGain: Float = 0
    var jetAirGain: Float = 0
    var jetSubFreq: Float = 60
    var jetSubGain: Float = 0
    var jetCutoffHz: Float = 500
    var jetMasterGain: Float = 0
    var jetRatio0: Float = 1.0
    var jetRatio1: Float = 1.25
    var jetRatio2: Float = 1.5
    var jetRatio3: Float = 2.0
}

struct CombustionPresetSpec {
    var cylinders: Int = 6
    var gains: [Float] = [1, 1, 1, 1, 1, 1]
    var offsets: [Float] = [0, 0, 0, 0, 0, 0]
    var roughness: Float = 0.24
    var width: Float = 1.15
    var maxTau: Float = 0.019
    var noise: Float = 0.22
    var crackle: Float = 0.5
    var direct: Float = 0.44
    var mech: Float = 0.05
    var pipeLen1: Float = 2.2
    var pipeFb1: Float = 0.52
    var pipeLen2: Float = 1.25
    var pipeFb2: Float = 0.36
    var bodyFreq: Float = 118
    var bodyGain: Float = 4.2
    var throatFreq: Float = 235
    var throatGain: Float = 3.6
    var halfOrder: Float = 0.35
    var rolloff: Float = 1.2
}

// MARK: - 单次特效槽（回火放炮 / 起动马达 / BOV / 开机和弦）
private struct OneShotVoice {
    var active: Bool = false
    var samples: [Float] = []
    var pos: Double = 0
    var rate: Double = 1.0
    var gain: Float = 0.6
    var sampleCount: Int = 0
}

private struct PulseVoice {
    var active: Bool = false
    var age: Float = 0
    var tau: Float = 0.01
    var amp: Float = 0
    var noise: Float = 0
}

// MARK: - 宝马 i3 原生高保真立体声声浪引擎（零削波失真、动态硬件采样率对齐、锁屏/CarPlay/汽水音乐 100% 稳定混音）
final class NativeRoarEngine {

    static let shared = NativeRoarEngine()

    private let engine = AVAudioEngine()
    private var sourceNode: AVAudioSourceNode?
    private var activeSampleRate: Double = 48000.0
    private var graphBuilt = false
    private var configObserverRegistered = false

    private let stateLock = RealtimeLock()
    private let loadQueue = DispatchQueue(label: "com.bimmer.roar.sampleload", qos: .userInitiated)

    // 缓存的采样包与真车回火放炮采样
    private var packCache: [String: LoadedSamplePack] = [:]
    private var popSamples: [[Float]] = []
    private var popSampleRates: [Double] = []

    // 主线程写入、音频线程 tryLock 读取的共享目标状态
    private var sharedParams = NativeAudioFrameParams()
    private var sharedPack: LoadedSamplePack?
    private var sharedPackGeneration: Int = 0
    private var sharedCombSpec = CombustionPresetSpec()
    private var sharedCombGeneration: Int = 0
    private var pendingOneShots: [(samples: [Float], rate: Double, gain: Float)] = []

    // 以下状态仅由音频实时渲染线程独占访问（无锁零分配）
    private var rtParams = NativeAudioFrameParams()
    private var rtPack: LoadedSamplePack?
    private var rtPackGeneration: Int = -1
    private var rtOnPhases = [Double](repeating: 0, count: 16)
    private var rtOffPhases = [Double](repeating: 0, count: 16)
    private var rtOnGains = [Float](repeating: 0, count: 16)
    private var rtOffGains = [Float](repeating: 0, count: 16)
    private var rtOnRates = [Double](repeating: 1.0, count: 16)
    private var rtOffRates = [Double](repeating: 1.0, count: 16)
    private var rtSmoothBlend: Float = 0.9
    private var rtSmoothSampleOut: Float = 0
    private var rtSmoothMasterVol: Float = 0
    private var rtSmoothSpeedBoost: Float = 1.0

    // Sample 模式 4 级高保真内部 Biquad（完全复刻 SampleEngine.ts，先滤波再输出，0 拉链杂音）
    private var rtSampleHp = BiquadFilter()
    private var rtSampleLowShelf = BiquadFilter()
    private var rtSamplePresence = BiquadFilter()
    private var rtSampleLp = BiquadFilter()
    private var rtSmoothHpHz: Float = 78
    private var rtSmoothLsDb: Float = 0
    private var rtSmoothPrDb: Float = 1.8
    private var rtSmoothCutHz: Float = 4000
    private var rtFilterUpdateCounter: Int = 0

    // Combustion 物理逐缸引擎实时状态 + 完整 5 级 Biquad 音色链
    private var rtCombSpec = CombustionPresetSpec()
    private var rtCombGeneration: Int = -1
    private var rtTheta: Float = 0
    private var rtAngles = [Float](repeating: 0, count: 16)
    private var rtPulses = [PulseVoice](repeating: PulseVoice(), count: 16)
    private var rtPulseSlot: Int = 0
    private var rtPipe1Buf = [Float](repeating: 0, count: 4096)
    private var rtPipe1Len: Int = 440
    private var rtPipe1Idx: Int = 0
    private var rtPipe1Lp: Float = 0
    private var rtPipe2Buf = [Float](repeating: 0, count: 4096)
    private var rtPipe2Len: Int = 250
    private var rtPipe2Idx: Int = 0
    private var rtPipe2Lp: Float = 0
    private var rtWarmLp: Float = 0
    private var rtDcX1: Float = 0
    private var rtDcY1: Float = 0
    private var rtMechEnv: Float = 0
    private var rtHarmPhaseA: Double = 0
    private var rtHarmPhaseB: Double = 0
    private var rtHalfPhase: Double = 0
    private var rtSubPhase1: Double = 0
    private var rtSubPhase2: Double = 0
    private var rtTurboPhase: Double = 0
    private var rtScPhase1: Double = 0
    private var rtScPhase2: Double = 0
    private var rtScAirLp: Float = 0
    private var rtScAirHp: Float = 0
    private var rtScSmoothGain: Float = 0
    // 不锈钢排气管尾段短反射腔体（11.3ms + 18.7ms 紧致金属反射，彻底消除干瘪合成感）
    private var rtTailBuf1 = [Float](repeating: 0, count: 2048)
    private var rtTailBuf2 = [Float](repeating: 0, count: 2048)
    private var rtTailIdx1: Int = 0
    private var rtTailIdx2: Int = 0
    private var rtTailLp1: Float = 0
    private var rtTailLp2: Float = 0
    private var rtCombLp = BiquadFilter()
    private var rtCombHp = BiquadFilter()
    private var rtCombBodyEq = BiquadFilter()
    private var rtCombThroatEq = BiquadFilter()
    private var rtCombMidScoop = BiquadFilter()
    private var rtCombSmoothCut: Float = 1600
    private var rtCombSmoothLevel: Float = 0
    private var rtCombSmoothSub: Float = 0

    // EV-Jet 科幻起飞实时状态
    private var rtJetPhases = [Double](repeating: 0, count: 6)
    private var rtJetSubPhaseA: Double = 0
    private var rtJetSubPhaseB: Double = 0
    private var rtJetLp1: Float = 0
    private var rtJetLp2: Float = 0
    private var rtPinkB0: Float = 0
    private var rtPinkB1: Float = 0
    private var rtPinkB2: Float = 0
    private var rtJetNoiseLp: Float = 0
    private var rtJetAirLp: Float = 0
    private var rtJetAirHp: Float = 0

    // 透明母带包络压缩/限幅器（替代 tanh 削波失真，彻底还原清澈宝马车载大音响听感！）
    private var rtCompEnv: Float = 0
    private var rtLimiterEnv: Float = 0

    // 极微立体声座舱扩展延迟（0.25ms 左右微差，避免宝马环绕车机把单声道全挤进中置单喇叭）
    private var rtStereoDelay = [Float](repeating: 0, count: 32)
    private var rtStereoIdx: Int = 0

    // 单次音效池 & 伪随机数状态
    private var rtOneShots = [OneShotVoice](repeating: OneShotVoice(), count: 8)
    private var rtOneShotSlot: Int = 0
    private var rtRng: UInt32 = 0x12345678

    private init() {
        preloadRealPopsAsync()
        registerEngineConfigurationObserver()
    }

    private func registerEngineConfigurationObserver() {
        if configObserverRegistered { return }
        configObserverRegistered = true
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleEngineConfigChange(_:)),
            name: .AVAudioEngineConfigurationChange,
            object: engine
        )
    }

    @objc private func handleEngineConfigChange(_ notification: Notification) {
        // 当连接/断开无线 CarPlay 或切换蓝牙车机导致硬件采样率/通道变化时，自动对齐新硬件格式无感重建！
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.stateLock.lock()
            let wasRunning = self.sharedParams.running
            self.stateLock.unlock()

            self.rebuildGraphForCurrentHardware()
            if wasRunning {
                self.startEngineSafely()
            }
        }
    }

    // MARK: - 按当前硬件真实采样率构建固定立体声音频图（直接连 mainMixerNode，0 外部 EQ 拉链杂音）
    private func resolveHardwareSampleRate() -> Double {
        let sessionSr = AVAudioSession.sharedInstance().sampleRate
        if sessionSr >= 22050.0 && sessionSr <= 96000.0 {
            return sessionSr
        }
        let hwSr = engine.outputNode.outputFormat(forBus: 0).sampleRate
        if hwSr >= 22050.0 && hwSr <= 96000.0 {
            return hwSr
        }
        return 48000.0
    }

    private func buildGraphIfNeeded() {
        let targetSr = resolveHardwareSampleRate()
        if graphBuilt && abs(targetSr - activeSampleRate) < 1.0 {
            return
        }
        rebuildGraphForCurrentHardware()
    }

    private func rebuildGraphForCurrentHardware() {
        if engine.isRunning {
            engine.stop()
        }
        if let oldSrc = sourceNode {
            engine.detach(oldSrc)
            sourceNode = nil
        }
        engine.reset()

        let sr = resolveHardwareSampleRate()
        activeSampleRate = sr

        // 重置内部 Biquad 状态并按新采样率初始化系数
        let srF = Float(sr)
        rtSampleHp.reset(); rtSampleHp.setHighPass(freq: rtSmoothHpHz, q: 0.7, sr: srF)
        rtSampleLowShelf.reset(); rtSampleLowShelf.setLowShelf(freq: 135, gainDb: rtSmoothLsDb, sr: srF)
        rtSamplePresence.reset(); rtSamplePresence.setPeaking(freq: 1650, q: 0.85, gainDb: rtSmoothPrDb, sr: srF)
        rtSampleLp.reset(); rtSampleLp.setLowPass(freq: rtSmoothCutHz, q: 0.65, sr: srF)

        rtCombHp.reset(); rtCombHp.setHighPass(freq: 68, q: 0.7, sr: srF)
        rtCombLp.reset(); rtCombLp.setLowPass(freq: rtCombSmoothCut, q: 0.95, sr: srF)
        rtCombBodyEq.reset(); rtCombBodyEq.setPeaking(freq: rtCombSpec.bodyFreq, q: 1.1, gainDb: rtCombSpec.bodyGain, sr: srF)
        rtCombThroatEq.reset(); rtCombThroatEq.setPeaking(freq: rtCombSpec.throatFreq, q: 1.4, gainDb: rtCombSpec.throatGain, sr: srF)
        rtCombMidScoop.reset(); rtCombMidScoop.setPeaking(freq: 860, q: 0.85, gainDb: -2.8, sr: srF)
        rtFilterUpdateCounter = 0

        // 强制更新排气管延迟长度匹配当前硬件采样率
        stateLock.lock()
        sharedCombGeneration += 1
        stateLock.unlock()

        // 使用标准双声道立体声非交错格式，完美适配无线 CarPlay 与宝马多喇叭声场
        guard let format = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: sr,
            channels: 2,
            interleaved: false
        ) else { return }

        let src = AVAudioSourceNode(format: format) { [weak self] _, _, frameCount, audioBufferList -> OSStatus in
            guard let self = self else { return noErr }
            self.renderAudio(frameCount: Int(frameCount), audioBufferList: audioBufferList, srDouble: sr)
            return noErr
        }
        sourceNode = src

        engine.attach(src)
        engine.connect(src, to: engine.mainMixerNode, format: format)
        engine.mainMixerNode.outputVolume = 1.0
        engine.prepare()
        graphBuilt = true
    }

    private func startEngineSafely() {
        if !engine.isRunning {
            do {
                try engine.start()
            } catch {
                print("NativeRoarEngine start error: \(error)")
                rebuildGraphForCurrentHardware()
                do {
                    try engine.start()
                } catch {
                    print("NativeRoarEngine retry start error: \(error)")
                }
            }
        }
    }

    // MARK: - 启停控制
    func start() {
        buildGraphIfNeeded()
        stateLock.lock()
        sharedParams.running = true
        stateLock.unlock()
        startEngineSafely()
    }

    func ensureRunningIfActive() {
        stateLock.lock()
        let shouldRun = sharedParams.running
        stateLock.unlock()

        guard shouldRun else { return }
        buildGraphIfNeeded()
        startEngineSafely()
    }

    func stop() {
        stateLock.lock()
        sharedParams.running = false
        sharedParams.masterVolume = 0
        sharedParams.sampleLevel = 0
        sharedParams.combLevel = 0
        sharedParams.jetMasterGain = 0
        stateLock.unlock()

        DispatchQueue.main.asyncAfter(deadline: .now() + 0.14) { [weak self] in
            guard let self = self else { return }
            self.stateLock.lock()
            let stillStopped = !self.sharedParams.running
            self.stateLock.unlock()
            if stillStopped && self.engine.isRunning {
                self.engine.pause()
            }
        }
    }

    func handleMediaServicesReset() {
        stateLock.lock()
        let wasRunning = sharedParams.running
        stateLock.unlock()

        rebuildGraphForCurrentHardware()
        if wasRunning {
            start()
        }
    }

    // MARK: - 车型切换与采样包加载
    func loadSamplePack(_ packId: String?, completion: ((Bool, String?) -> Void)? = nil) {
        guard let packId = packId, !packId.isEmpty else {
            stateLock.lock()
            sharedPack = nil
            sharedPackGeneration += 1
            stateLock.unlock()
            completion?(false, nil)
            return
        }

        if let cached = packCache[packId] {
            stateLock.lock()
            sharedPack = cached
            sharedPackGeneration += 1
            stateLock.unlock()
            completion?(true, packId)
            return
        }

        loadQueue.async { [weak self] in
            guard let self = self else { return }
            guard let loaded = self.readSamplePackFromBundle(packId: packId) else {
                DispatchQueue.main.async {
                    completion?(false, nil)
                }
                return
            }

            DispatchQueue.main.async {
                self.packCache[packId] = loaded
                self.stateLock.lock()
                self.sharedPack = loaded
                self.sharedPackGeneration += 1
                self.stateLock.unlock()
                completion?(true, packId)
            }
        }
    }

    func setCombustionPreset(_ spec: CombustionPresetSpec) {
        stateLock.lock()
        sharedCombSpec = spec
        sharedCombGeneration += 1
        stateLock.unlock()
    }

    // MARK: - 高频实时帧更新（纯内存赋值，不碰任何主线程 AudioUnit，绝对零拉链杂音）
    func updateFrame(_ params: NativeAudioFrameParams) {
        stateLock.lock()
        let wasRunning = sharedParams.running
        sharedParams = params
        sharedParams.running = wasRunning && params.running
        stateLock.unlock()
    }

    // MARK: - 单次音效（走独立纯净特效通道，绝不被引擎低通闷住）
    func triggerPop(strength: Float, rate: Float) {
        guard !popSamples.isEmpty else { return }
        let idx = Int.random(in: 0..<popSamples.count)
        let samples = popSamples[idx]
        let sr = popSampleRates[idx]
        let adjRate = (sr / activeSampleRate) * Double(max(0.75, min(1.3, rate)))
        let gain = max(0.05, min(0.78, strength))
        enqueueOneShot(samples: samples, rate: adjRate, gain: gain)
    }

    func triggerBlowOff(strength: Float) {
        let sr = activeSampleRate
        let dur = 0.36
        let count = Int(sr * dur)
        var buf = [Float](repeating: 0, count: count)
        var bpLp: Float = 0
        var bpHp: Float = 0
        var rng: UInt32 = UInt32.random(in: 1...UInt32.max)
        for i in 0..<count {
            let t = Double(i) / sr
            rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5
            let w = (Float(rng & 0xFFFF) / 32768.0) - 1.0
            let freq = Float(3600.0 * pow(0.32, t / dur))
            let a = min(0.75, max(0.05, (2.0 * Float.pi * freq) / Float(sr)))
            bpLp += a * (w - bpLp)
            bpHp += (a * 0.45) * (bpLp - bpHp)
            let env = Float(min(1.0, t / 0.025) * exp(-t / 0.14))
            buf[i] = (bpLp - bpHp) * env * 1.2
        }
        enqueueOneShot(samples: buf, rate: 1.0, gain: max(0.05, min(0.45, strength)))
    }

    func playStarter(cylinders: Int) {
        let sr = activeSampleRate
        let dur = 0.56
        let count = Int(sr * dur)
        var buf = [Float](repeating: 0, count: count)
        let cyl = Double(max(2, cylinders))
        var angle = 0.0
        var gearPhase = 0.0
        var lp: Float = 0
        var rng: UInt32 = 0x9E3779B9
        for i in 0..<count {
            let t = Double(i) / sr
            let comp = pow(cos((angle * cyl * Double.pi) / 360.0), 4.0)
            let crankRpm = 220.0 - 44.0 * comp
            angle += (crankRpm / 60.0) * 360.0 / sr
            gearPhase += (2.0 * Double.pi * (crankRpm * 3.6)) / sr
            let env = min(1.0, t / 0.04) * min(1.0, (dur - t) / 0.09)
            let gear = sin(gearPhase) * 0.22 + sin(gearPhase * 2.0) * 0.12
            let thump = sin((angle * cyl * Double.pi) / 180.0) * 0.55 * (0.4 + 0.6 * comp)
            rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5
            let brush = (Double(rng & 0xFFFF) / 32768.0 - 1.0) * 0.1
            let raw = Float(tanh((gear + thump + brush) * 1.45) * env * 0.55)
            lp += 0.22 * (raw - lp)
            buf[i] = lp
        }
        enqueueOneShot(samples: buf, rate: 1.0, gain: 0.65)
    }

    func playEvBootChime() {
        let sr = activeSampleRate
        let dur = 1.35
        let count = Int(sr * dur)
        var buf = [Float](repeating: 0, count: count)
        let notes: [Double] = [146.83, 220.0, 293.66, 369.99]
        var phases = [Double](repeating: 0, count: notes.count)
        for i in 0..<count {
            let t = Double(i) / sr
            var sum: Double = 0
            for n in 0..<notes.count {
                let ramp = min(1.0, t / 0.55)
                let freq = notes[n] * (0.92 + 0.08 * ramp)
                phases[n] += (2.0 * Double.pi * freq) / sr
                let attack = 0.25 + Double(n) * 0.06
                let env: Double = (t < attack) ? (t / attack) : exp(-(t - attack) / 0.38)
                sum += sin(phases[n]) * env * 0.16
            }
            buf[i] = Float(sum)
        }
        enqueueOneShot(samples: buf, rate: 1.0, gain: 0.72)
    }

    /// ZF 8AT / M DCT / DSG 高负载升档紧致低沉换挡冲击声（Shift Thump，非炸街放炮）
    func playShiftThump(strength: Float) {
        let sr = activeSampleRate
        let dur = 0.085
        let count = Int(sr * dur)
        var buf = [Float](repeating: 0, count: count)
        var phase = 0.0
        var lp: Float = 0
        var rng: UInt32 = UInt32.random(in: 1...UInt32.max)
        for i in 0..<count {
            let t = Double(i) / sr
            // 138Hz -> 58Hz 快速下潜低频排气压力闷击 + 极短气浪噗声
            let freq = 58.0 + 80.0 * exp(-t / 0.018)
            phase += (2.0 * Double.pi * freq) / sr
            let thumpEnv = min(1.0, t / 0.004) * exp(-t / 0.024)
            rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5
            let air = (Float(rng & 0xFFFF) / 32768.0 - 1.0) * Float(exp(-t / 0.014)) * 0.45
            let raw = Float(sin(phase) * thumpEnv * 0.85) + air
            lp += 0.14 * (raw - lp)
            buf[i] = tanh(lp * 1.35) * 0.85
        }
        enqueueOneShot(samples: buf, rate: 1.0, gain: max(0.08, min(0.75, strength)))
    }

    private func enqueueOneShot(samples: [Float], rate: Double, gain: Float) {
        guard !samples.isEmpty else { return }
        stateLock.lock()
        if pendingOneShots.count < 8 {
            pendingOneShots.append((samples: samples, rate: rate, gain: gain))
        }
        stateLock.unlock()
    }

    // MARK: - 从 Bundle 读取 WAV
    private func preloadRealPopsAsync() {
        loadQueue.async { [weak self] in
            guard let self = self else { return }
            guard let baseURL = Bundle.main.resourceURL?.appendingPathComponent("public/samples/pops") else { return }
            let manifestURL = baseURL.appendingPathComponent("manifest.json")
            guard let data = try? Data(contentsOf: manifestURL),
                  let manifest = try? JSONDecoder().decode(PopsManifest.self, from: data),
                  let files = manifest.files else { return }

            var loadedSamples: [[Float]] = []
            var loadedRates: [Double] = []
            for f in files {
                let wavURL = baseURL.appendingPathComponent(f)
                if let (pcm, sr) = self.readMonoFloatWav(url: wavURL) {
                    loadedSamples.append(pcm)
                    loadedRates.append(sr)
                }
            }
            DispatchQueue.main.async {
                self.popSamples = loadedSamples
                self.popSampleRates = loadedRates
            }
        }
    }

    private func readSamplePackFromBundle(packId: String) -> LoadedSamplePack? {
        guard let baseURL = Bundle.main.resourceURL?.appendingPathComponent("public/samples/\(packId)") else {
            return nil
        }
        let manifestURL = baseURL.appendingPathComponent("manifest.json")
        guard let data = try? Data(contentsOf: manifestURL),
              let manifest = try? JSONDecoder().decode(SamplePackManifest.self, from: data) else {
            return nil
        }

        var onLayers: [SampleLayerData] = []
        var offLayers: [SampleLayerData] = []

        for item in manifest.loops {
            let wavURL = baseURL.appendingPathComponent(item.file)
            guard let (pcm, sr) = readMonoFloatWav(url: wavURL), !pcm.isEmpty else { continue }
            let layer = SampleLayerData(
                rpm: item.rpm,
                baseGain: Float(item.gain ?? 1.0),
                sampleRate: sr,
                samples: pcm
            )
            if item.layer == "off" {
                offLayers.append(layer)
            } else {
                onLayers.append(layer)
            }
        }

        onLayers.sort { $0.rpm < $1.rpm }
        offLayers.sort { $0.rpm < $1.rpm }

        guard !onLayers.isEmpty else { return nil }
        return LoadedSamplePack(packId: packId, onLayers: onLayers, offLayers: offLayers)
    }

    private func readMonoFloatWav(url: URL) -> ([Float], Double)? {
        guard let audioFile = try? AVAudioFile(forReading: url) else { return nil }
        let fileFormat = audioFile.processingFormat
        let frameCount = AVAudioFrameCount(audioFile.length)
        guard frameCount > 0 else { return nil }

        guard let readFormat = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: fileFormat.sampleRate,
            channels: fileFormat.channelCount,
            interleaved: false
        ), let buffer = AVAudioPCMBuffer(pcmFormat: readFormat, frameCapacity: frameCount) else {
            return nil
        }

        do {
            try audioFile.read(into: buffer)
        } catch {
            return nil
        }

        let count = Int(buffer.frameLength)
        guard count > 0, let channelData = buffer.floatChannelData else { return nil }

        var mono = [Float](repeating: 0, count: count)
        let channels = Int(readFormat.channelCount)
        if channels == 1 {
            let ptr = channelData[0]
            for i in 0..<count { mono[i] = ptr[i] }
        } else {
            let inv = 1.0 / Float(channels)
            for ch in 0..<channels {
                let ptr = channelData[ch]
                for i in 0..<count { mono[i] += ptr[i] * inv }
            }
        }
        return (mono, fileFormat.sampleRate)
    }

    // MARK: - 核心实时音频渲染回调（100% Real-Time Safe，线性高保真零削波）
    @inline(__always)
    private func nextRandFloat() -> Float {
        var x = rtRng
        x ^= x << 13
        x ^= x >> 17
        x ^= x << 5
        rtRng = x
        return Float(x) * (1.0 / 4294967296.0)
    }

    private func syncRealtimeStateIfPossible(srFloat: Float) {
        if !stateLock.tryLock() { return }
        rtParams = sharedParams

        if sharedPackGeneration != rtPackGeneration {
            rtPack = sharedPack
            rtPackGeneration = sharedPackGeneration
            for i in 0..<16 {
                rtOnPhases[i] = Double((i * 1973) % 4096)
                rtOffPhases[i] = Double((i * 2311) % 4096)
                rtOnGains[i] = 0
                rtOffGains[i] = 0
            }
            rtSampleHp.reset()
            rtSampleLowShelf.reset()
            rtSamplePresence.reset()
            rtSampleLp.reset()
        }

        if sharedCombGeneration != rtCombGeneration {
            rtCombSpec = sharedCombSpec
            rtCombGeneration = sharedCombGeneration
            let cyl = max(1, min(16, rtCombSpec.cylinders))
            for i in 0..<cyl {
                let off = i < rtCombSpec.offsets.count ? rtCombSpec.offsets[i] : 0
                var a = (720.0 * Float(i)) / Float(cyl) + off
                a = a.truncatingRemainder(dividingBy: 720.0)
                if a < 0 { a += 720.0 }
                rtAngles[i] = a
            }
            rtPipe1Len = max(16, min(4095, Int(((2.0 * rtCombSpec.pipeLen1) / 480.0) * srFloat)))
            rtPipe2Len = max(16, min(4095, Int(((2.0 * rtCombSpec.pipeLen2) / 480.0) * srFloat)))
            rtCombBodyEq.setPeaking(freq: rtCombSpec.bodyFreq, q: 1.1, gainDb: rtCombSpec.bodyGain, sr: srFloat)
            rtCombThroatEq.setPeaking(freq: rtCombSpec.throatFreq, q: 1.4, gainDb: rtCombSpec.throatGain, sr: srFloat)
            rtCombMidScoop.setPeaking(freq: 860, q: 0.85, gainDb: -2.8, sr: srFloat)
            rtCombHp.setHighPass(freq: 68, q: 0.7, sr: srFloat)
        }

        if !pendingOneShots.isEmpty {
            for item in pendingOneShots {
                let slot = rtOneShotSlot
                rtOneShotSlot = (slot + 1) % rtOneShots.count
                rtOneShots[slot].samples = item.samples
                rtOneShots[slot].sampleCount = item.samples.count
                rtOneShots[slot].pos = 0
                rtOneShots[slot].rate = item.rate
                rtOneShots[slot].gain = item.gain
                rtOneShots[slot].active = true
            }
            pendingOneShots.removeAll(keepingCapacity: true)
        }
        stateLock.unlock()
    }

    private func renderAudio(frameCount: Int, audioBufferList: UnsafeMutablePointer<AudioBufferList>, srDouble: Double) {
        let srFloat = Float(srDouble)
        syncRealtimeStateIfPossible(srFloat: srFloat)

        let abl = UnsafeMutableAudioBufferListPointer(audioBufferList)
        guard abl.count >= 1, let rawL = abl[0].mData else { return }
        let outL = rawL.assumingMemoryBound(to: Float.self)
        let outR: UnsafeMutablePointer<Float>? = (abl.count >= 2 && abl[1].mData != nil)
            ? abl[1].mData!.assumingMemoryBound(to: Float.self)
            : nil

        let p = rtParams
        let targetMaster: Float = p.running ? max(0, min(2.2, p.masterVolume)) : 0
        let targetSpeedBoost: Float = max(1.0, min(1.85, p.speedBoostGain))

        // Sample 模式块级权重计算
        var targetOnGains = (Float(0), Float(0), Float(0), Float(0), Float(0), Float(0), Float(0), Float(0),
                             Float(0), Float(0), Float(0), Float(0), Float(0), Float(0), Float(0), Float(0))
        var targetOffGains = (Float(0), Float(0), Float(0), Float(0), Float(0), Float(0), Float(0), Float(0),
                              Float(0), Float(0), Float(0), Float(0), Float(0), Float(0), Float(0), Float(0))
        var targetOnRates = (Double(1), Double(1), Double(1), Double(1), Double(1), Double(1), Double(1), Double(1),
                             Double(1), Double(1), Double(1), Double(1), Double(1), Double(1), Double(1), Double(1))
        var targetOffRates = (Double(1), Double(1), Double(1), Double(1), Double(1), Double(1), Double(1), Double(1),
                              Double(1), Double(1), Double(1), Double(1), Double(1), Double(1), Double(1), Double(1))

        let activePack = (p.mode == .sample) ? rtPack : nil
        let onCount = min(16, activePack?.onLayers.count ?? 0)
        let offCount = min(16, activePack?.offLayers.count ?? 0)

        if let pack = activePack, onCount > 0 {
            let hasOff = offCount > 0
            let onMix: Float
            let offMix: Float
            if hasOff {
                let targetBlend: Float = p.sampleOverrun ? 0.78 : max(0.86, min(0.98, 0.86 + p.sampleLoad * 0.12))
                rtSmoothBlend += (targetBlend - rtSmoothBlend) * 0.25
                onMix = sin(rtSmoothBlend * Float.pi * 0.5)
                offMix = cos(rtSmoothBlend * Float.pi * 0.5)
            } else {
                onMix = 1.0
                offMix = 0.0
            }

            let clampedRpm = Double(max(300, p.sampleRpm))
            let logR = log(clampedRpm)

            withUnsafeMutablePointer(to: &targetOnGains) { tgPtr in
                let tg = UnsafeMutableRawPointer(tgPtr).assumingMemoryBound(to: Float.self)
                withUnsafeMutablePointer(to: &targetOnRates) { trPtr in
                    let tr = UnsafeMutableRawPointer(trPtr).assumingMemoryBound(to: Double.self)
                    computeLayerTargets(layers: pack.onLayers, count: onCount, rpm: clampedRpm, logR: logR, trackWeight: onMix, srDouble: srDouble, outGains: tg, outRates: tr)
                }
            }
            if hasOff {
                withUnsafeMutablePointer(to: &targetOffGains) { tgPtr in
                    let tg = UnsafeMutableRawPointer(tgPtr).assumingMemoryBound(to: Float.self)
                    withUnsafeMutablePointer(to: &targetOffRates) { trPtr in
                        let tr = UnsafeMutableRawPointer(trPtr).assumingMemoryBound(to: Double.self)
                        computeLayerTargets(layers: pack.offLayers, count: offCount, rpm: clampedRpm, logR: logR, trackWeight: offMix, srDouble: srDouble, outGains: tg, outRates: tr)
                    }
                }
            }
        }

        let targetSampleOut: Float = (p.mode == .sample && p.running && p.sampleLevel > 0.0005) ? min(1.15, p.sampleLevel) : 0
        let dt = Float(1.0 / srDouble)

        // Combustion 块级预计算
        let combCyl = max(1, min(16, rtCombSpec.cylinders))
        let combRpm = max(0, p.combRpm)
        let combDTheta = (combRpm / 60.0) * 360.0 * dt
        let combBaseTau = max(0.00085, min(rtCombSpec.maxTau, (rtCombSpec.width * 138.0) / (max(combRpm, 280.0) * Float(combCyl))))
        let combWarmAlpha = min(0.65, 0.16 + p.combLoad * 0.24 + min(1.0, combRpm / 7000.0) * 0.22)
        let combTargetLvl: Float = (p.mode == .combustion && p.running) ? min(1.2, p.combLevel) : 0
        let combTargetSub: Float = (p.mode == .combustion && p.running) ? min(0.5, p.combSubGain) : 0
        let jetCutAlpha = min(0.75, max(0.015, (2.0 * Float.pi * p.jetCutoffHz) / srFloat))

        // 动态压缩/限幅器时间常数（0.5ms 极速透明砖墙限幅，大声对抗汽水音乐且绝不破音）
        let compAttack = Float(1.0 - exp(-1.0 / (srDouble * 0.010)))
        let compRelease = Float(1.0 - exp(-1.0 / (srDouble * 0.140)))
        let limAttack = Float(1.0 - exp(-1.0 / (srDouble * 0.0005)))
        let limRelease = Float(1.0 - exp(-1.0 / (srDouble * 0.085)))
        let stereoDelayTap = max(4, min(28, Int(srDouble * 0.00025))) // 0.25ms 极自然座舱立体声宽度

        withUnsafePointer(to: &targetOnGains) { onGPtr in
            let onGT = UnsafeRawPointer(onGPtr).assumingMemoryBound(to: Float.self)
            withUnsafePointer(to: &targetOffGains) { offGPtr in
                let offGT = UnsafeRawPointer(offGPtr).assumingMemoryBound(to: Float.self)
                withUnsafePointer(to: &targetOnRates) { onRPtr in
                    let onRT = UnsafeRawPointer(onRPtr).assumingMemoryBound(to: Double.self)
                    withUnsafePointer(to: &targetOffRates) { offRPtr in
                        let offRT = UnsafeRawPointer(offRPtr).assumingMemoryBound(to: Double.self)

                        for frame in 0..<frameCount {
                            rtSmoothMasterVol += (targetMaster - rtSmoothMasterVol) * 0.0012
                            rtSmoothSpeedBoost += (targetSpeedBoost - rtSmoothSpeedBoost) * 0.0006

                            // 每 64 帧（约 1.3ms）平滑更新一次内部 Biquad 滤波器系数，彻底 0 拉链杂音！
                            rtFilterUpdateCounter += 1
                            if rtFilterUpdateCounter >= 64 {
                                rtFilterUpdateCounter = 0
                                if p.mode == .sample {
                                    rtSmoothHpHz += (p.sampleHighpassHz - rtSmoothHpHz) * 0.08
                                    rtSmoothLsDb += (p.sampleLowShelfDb - rtSmoothLsDb) * 0.08
                                    rtSmoothPrDb += (p.samplePresenceDb - rtSmoothPrDb) * 0.08
                                    rtSmoothCutHz += (p.sampleCutoffHz - rtSmoothCutHz) * 0.12
                                    rtSampleHp.setHighPass(freq: rtSmoothHpHz, q: 0.7, sr: srFloat)
                                    rtSampleLowShelf.setLowShelf(freq: 135, gainDb: rtSmoothLsDb, sr: srFloat)
                                    rtSamplePresence.setPeaking(freq: 1650, q: 0.85, gainDb: rtSmoothPrDb, sr: srFloat)
                                    rtSampleLp.setLowPass(freq: rtSmoothCutHz, q: 0.65, sr: srFloat)
                                } else if p.mode == .combustion {
                                    let targetCut = max(220, min(9500, p.combCutoffHz))
                                    rtCombSmoothCut += (targetCut - rtCombSmoothCut) * 0.12
                                    rtCombLp.setLowPass(freq: rtCombSmoothCut, q: 0.95, sr: srFloat)
                                }
                            }

                            var engineSample: Float = 0

                            if let pack = activePack, onCount > 0 {
                                rtSmoothSampleOut += (targetSampleOut - rtSmoothSampleOut) * 0.0018
                                if rtSmoothSampleOut > 0.00005 {
                                    var mix: Float = 0
                                    for i in 0..<onCount {
                                        rtOnGains[i] += (onGT[i] - rtOnGains[i]) * 0.002
                                        rtOnRates[i] += (onRT[i] - rtOnRates[i]) * 0.002
                                        let g = rtOnGains[i]
                                        if g > 0.0002 {
                                            let layer = pack.onLayers[i]
                                            mix += readInterpolatedSample(layer: layer, phase: &rtOnPhases[i], inc: rtOnRates[i]) * g
                                        }
                                    }
                                    for i in 0..<offCount {
                                        rtOffGains[i] += (offGT[i] - rtOffGains[i]) * 0.002
                                        rtOffRates[i] += (offRT[i] - rtOffRates[i]) * 0.002
                                        let g = rtOffGains[i]
                                        if g > 0.0002 {
                                            let layer = pack.offLayers[i]
                                            mix += readInterpolatedSample(layer: layer, phase: &rtOffPhases[i], inc: rtOffRates[i]) * g
                                        }
                                    }
                                    // 严格复刻 SampleEngine.ts 信号链顺序：HighPass -> LowShelf -> Presence -> LowPass -> OutputGain
                                    var filt = rtSampleHp.process(mix)
                                    filt = rtSampleLowShelf.process(filt)
                                    filt = rtSamplePresence.process(filt)
                                    filt = rtSampleLp.process(filt)
                                    engineSample = filt * rtSmoothSampleOut
                                }
                            } else if p.mode == .combustion {
                                rtCombSmoothLevel += (combTargetLvl - rtCombSmoothLevel) * 0.0018
                                rtCombSmoothSub += (combTargetSub - rtCombSmoothSub) * 0.0018
                                if combRpm >= 40 && (rtCombSmoothLevel > 0.0001 || rtCombSmoothSub > 0.0001) {
                                    engineSample = renderCombustionSample(
                                        p: p,
                                        cyl: combCyl,
                                        dTheta: combDTheta,
                                        baseTau: combBaseTau,
                                        warmAlpha: combWarmAlpha,
                                        dt: dt,
                                        srDouble: srDouble
                                    )
                                }
                            } else if p.mode == .evJet && p.running && p.jetMasterGain > 0.0001 {
                                engineSample = renderEvJetSample(p: p, cutAlpha: jetCutAlpha, srDouble: srDouble)
                            }

                            // 1. 引擎主总线透明压缩（释放动态净空，对抗汽水音乐 -7LUFS 满幅响度）
                            let absEng = abs(engineSample)
                            rtCompEnv += (absEng > rtCompEnv ? compAttack : compRelease) * (absEng - rtCompEnv)
                            let compThresh: Float = 0.42
                            var compGain: Float = 1.0
                            if rtCompEnv > compThresh {
                                let over = rtCompEnv / compThresh
                                compGain = pow(over, (1.0 / 3.0) - 1.0)
                            }
                            let busAfterSpeed = engineSample * compGain * rtSmoothSpeedBoost

                            // 2. 叠加独立纯净特效声（回火放炮 / 起动马达 / BOV / 开机和弦，不经过引擎低通！）
                            var fxSample: Float = 0
                            for i in 0..<rtOneShots.count {
                                if !rtOneShots[i].active { continue }
                                let pos = rtOneShots[i].pos
                                let idx0 = Int(pos)
                                let cnt = rtOneShots[i].sampleCount
                                if idx0 >= cnt - 1 {
                                    rtOneShots[i].active = false
                                    continue
                                }
                                let frac = Float(pos - Double(idx0))
                                let s0 = rtOneShots[i].samples[idx0]
                                let s1 = rtOneShots[i].samples[idx0 + 1]
                                fxSample += (s0 + (s1 - s0) * frac) * rtOneShots[i].gain
                                rtOneShots[i].pos = pos + rtOneShots[i].rate
                            }

                            // 3. 主音量先推入，再由 0.86 透明极速砖墙限幅器兜底（让 0%~200% 主音量线性有力且绝不破音！）
                            let boosted = (busAfterSpeed + fxSample * 0.65) * 1.18 * rtSmoothMasterVol
                            let absBoosted = abs(boosted)
                            rtLimiterEnv += (absBoosted > rtLimiterEnv ? limAttack : limRelease) * (absBoosted - rtLimiterEnv)
                            let limThresh: Float = 0.86
                            var limGain: Float = 1.0
                            if rtLimiterEnv > limThresh {
                                let over = rtLimiterEnv / limThresh
                                limGain = pow(over, (1.0 / 20.0) - 1.0)
                            }

                            var finalMono = boosted * limGain
                            if finalMono > 0.96 { finalMono = 0.96 }
                            else if finalMono < -0.96 { finalMono = -0.96 }

                            outL[frame] = finalMono
                            if let rightBuf = outR {
                                // 0.25ms 极克制微差（94% 主声 + 6% 微延）让宝马多喇叭车机呈现自然宽阔座舱声场
                                rtStereoDelay[rtStereoIdx] = finalMono
                                let delayedIdx = (rtStereoIdx + 32 - stereoDelayTap) & 31
                                let delayed = rtStereoDelay[delayedIdx]
                                rtStereoIdx = (rtStereoIdx + 1) & 31
                                rightBuf[frame] = finalMono * 0.94 + delayed * 0.06
                            }
                        }
                    }
                }
            }
        }
    }

    @inline(__always)
    private func computeLayerTargets(
        layers: [SampleLayerData],
        count: Int,
        rpm: Double,
        logR: Double,
        trackWeight: Float,
        srDouble: Double,
        outGains: UnsafeMutablePointer<Float>,
        outRates: UnsafeMutablePointer<Double>
    ) {
        for i in 0..<count {
            let layer = layers[i]
            var w: Float = 0
            if count == 1 {
                w = 1
            } else if i == 0 && logR <= layer.logRpm {
                w = 1
            } else if i == count - 1 && logR >= layer.logRpm {
                w = 1
            } else if i < count - 1 && logR >= layer.logRpm && logR <= layers[i + 1].logRpm {
                let t = (logR - layer.logRpm) / max(0.001, layers[i + 1].logRpm - layer.logRpm)
                w = Float(cos(t * Double.pi * 0.5))
            } else if i > 0 && logR >= layers[i - 1].logRpm && logR <= layer.logRpm {
                let t = (logR - layers[i - 1].logRpm) / max(0.001, layer.logRpm - layers[i - 1].logRpm)
                w = Float(sin(t * Double.pi * 0.5))
            }

            let pitchRatio = max(0.36, min(2.0, rpm / layer.rpm))
            outRates[i] = (layer.sampleRate / srDouble) * pitchRatio
            outGains[i] = w * trackWeight * layer.baseGain
        }
    }

    @inline(__always)
    private func readInterpolatedSample(layer: SampleLayerData, phase: inout Double, inc: Double) -> Float {
        let count = layer.frameCount
        if count <= 1 { return 0 }
        let idx0 = Int(phase) % count
        let idx1 = (idx0 + 1) % count
        let frac = Float(phase - floor(phase))
        let s0 = layer.samples[idx0]
        let s1 = layer.samples[idx1]
        var next = phase + inc
        let countD = Double(count)
        while next >= countD { next -= countD }
        phase = next
        return s0 + (s1 - s0) * frac
    }

    @inline(__always)
    private func renderCombustionSample(
        p: NativeAudioFrameParams,
        cyl: Int,
        dTheta: Float,
        baseTau: Float,
        warmAlpha: Float,
        dt: Float,
        srDouble: Double
    ) -> Float {
        let prevTheta = rtTheta
        var nextTheta = prevTheta + dTheta
        let wrapped = nextTheta >= 720.0
        if wrapped { nextTheta -= 720.0 }

        for c in 0..<cyl {
            let fireAngle = rtAngles[c]
            let crossed = wrapped
                ? (fireAngle >= prevTheta || fireAngle < nextTheta)
                : (fireAngle >= prevTheta && fireAngle < nextTheta)
            if crossed {
                let jitter = 1.0 + (nextRandFloat() - 0.5) * rtCombSpec.roughness * 0.26
                let gBase = rtCombSpec.gains.isEmpty ? 1.0 : rtCombSpec.gains[c % rtCombSpec.gains.count]
                let cylGain = gBase * jitter
                let slot = rtPulseSlot
                rtPulseSlot = (slot + 1) % 16

                if p.combOverrun {
                    let r = nextRandFloat()
                    if r > 0.34 {
                        let pw: Float = r > 0.82 ? 0.58 : (0.24 + r * 0.22)
                        rtPulses[slot] = PulseVoice(active: true, age: 0, tau: baseTau * 0.86, amp: cylGain * pw, noise: 0.03)
                    }
                    if p.combPopsEnabled && nextRandFloat() < 0.065 * rtCombSpec.crackle {
                        let bSlot = (slot + 1) % 16
                        rtPulseSlot = bSlot
                        rtPulses[bSlot] = PulseVoice(active: true, age: 0, tau: baseTau * 0.52, amp: 1.45 + nextRandFloat() * 1.0, noise: 0.95)
                    }
                } else {
                    let amp = cylGain * (0.52 + 0.78 * p.combLoad)
                    let tau = baseTau * (1.14 - 0.2 * p.combLoad)
                    let noiseAmt = rtCombSpec.noise * (0.55 + 0.65 * p.combLoad)
                    rtPulses[slot] = PulseVoice(active: true, age: 0, tau: tau, amp: amp, noise: noiseAmt)
                }
                if rtCombSpec.mech > 0 {
                    rtMechEnv = min(1.0, rtMechEnv + 0.25 * rtCombSpec.mech)
                }
            }
        }
        rtTheta = nextTheta

        var s: Float = 0
        for i in 0..<16 {
            if !rtPulses[i].active { continue }
            let x = rtPulses[i].age / rtPulses[i].tau
            if x > 14.0 {
                rtPulses[i].active = false
                continue
            }
            let e1 = x * exp(1.0 - x)
            let x3 = x * 0.36
            let e2 = 0.42 * x3 * exp(1.0 - x3)
            let w = nextRandFloat() * 2.0 - 1.0
            let nTerm = 0.34 * w * exp(-x * 0.65) * rtPulses[i].noise
            s += rtPulses[i].amp * (e1 - e2 + nTerm)
            rtPulses[i].age += dt
        }

        if rtMechEnv > 0.0001 {
            s += (nextRandFloat() * 2.0 - 1.0) * rtMechEnv * 0.1
            rtMechEnv *= 0.996
        }

        let fbScale: Float = p.combOverrun ? 0.56 : 1.0
        let d1 = rtPipe1Buf[rtPipe1Idx]
        rtPipe1Lp = d1 * 0.52 + rtPipe1Lp * 0.48
        rtPipe1Buf[rtPipe1Idx] = s + rtPipe1Lp * rtCombSpec.pipeFb1 * fbScale
        rtPipe1Idx = (rtPipe1Idx + 1) % rtPipe1Len

        let d2 = rtPipe2Buf[rtPipe2Idx]
        rtPipe2Lp = d2 * 0.52 + rtPipe2Lp * 0.48
        rtPipe2Buf[rtPipe2Idx] = s + rtPipe2Lp * rtCombSpec.pipeFb2 * fbScale
        rtPipe2Idx = (rtPipe2Idx + 1) % rtPipe2Len

        let combSum = (rtPipe1Lp + rtPipe2Lp) * 0.5
        let mixed = rtCombSpec.direct * s + combSum * (1.18 - rtCombSpec.direct * 0.42)
        let curAlpha = p.combOverrun ? min(0.42, warmAlpha + 0.08) : warmAlpha
        rtWarmLp += curAlpha * (mixed - rtWarmLp)
        let shaped = tanh(rtWarmLp * 1.15) * 0.58

        // DC Blocker
        let dcY = shaped - rtDcX1 + 0.995 * rtDcY1
        rtDcX1 = shaped
        rtDcY1 = dcY

        // 叠加按车型 halfOrder / rolloff 定制的 5 阶气缸谐波基底（精准区分直六/五缸/十字V8/平面V8！）
        let firingHz = Double(max(12.0, (p.combRpm / 120.0) * Float(cyl)))
        let twoPiOverSr = (2.0 * Double.pi) / srDouble
        rtHalfPhase += (firingHz * 0.5) * twoPiOverSr
        if rtHalfPhase > 2.0 * Double.pi { rtHalfPhase -= 2.0 * Double.pi }
        rtHarmPhaseA += firingHz * twoPiOverSr
        if rtHarmPhaseA > 2.0 * Double.pi { rtHarmPhaseA -= 2.0 * Double.pi }
        rtHarmPhaseB += (firingHz * 1.004) * twoPiOverSr
        if rtHarmPhaseB > 2.0 * Double.pi { rtHarmPhaseB -= 2.0 * Double.pi }

        let halfW = max(0.0, min(0.9, rtCombSpec.halfOrder)) * 0.42
        let highRoll = max(0.2, min(1.0, 1.38 - rtCombSpec.rolloff * 0.65))
        let harmMix: Float = p.combOverrun ? 0.04 : 0.24
        let h05 = Float(sin(rtHalfPhase)) * halfW
        let h10 = Float(sin(rtHarmPhaseA)) * 0.50 + Float(sin(rtHarmPhaseB)) * 0.22
        let h15 = Float(sin(rtHalfPhase * 3.0)) * halfW * 0.55
        let h20 = Float(sin(rtHarmPhaseA * 2.0)) * (0.26 * highRoll)
        let h30 = Float(sin(rtHarmPhaseA * 3.0)) * (0.14 * highRoll)
        let harmSig = (h05 + h10 + h15 + h20 + h30) * harmMix

        // 完整 5 级排气音色链：动态 2 阶低通 -> BodyEQ -> ThroatEQ -> MidScoop (-2.8dB 去鼻音) -> 68Hz 高通
        var tone = rtCombLp.process(dcY + harmSig)
        tone = rtCombBodyEq.process(tone)
        tone = rtCombThroatEq.process(tone)
        tone = rtCombMidScoop.process(tone)
        tone = rtCombHp.process(tone)

        // 双延迟不锈钢排气管尾段紧致短反射（11.3ms + 18.7ms，无山洞感，显著增强真车排气金属腔体厚度）
        let tLen1 = max(64, min(2040, Int(srDouble * 0.0113)))
        let tLen2 = max(64, min(2040, Int(srDouble * 0.0187)))
        let ref1 = rtTailBuf1[rtTailIdx1]
        rtTailLp1 = ref1 * 0.45 + rtTailLp1 * 0.55
        rtTailBuf1[rtTailIdx1] = tone + rtTailLp1 * 0.26
        rtTailIdx1 = (rtTailIdx1 + 1) % tLen1

        let ref2 = rtTailBuf2[rtTailIdx2]
        rtTailLp2 = ref2 * 0.38 + rtTailLp2 * 0.62
        rtTailBuf2[rtTailIdx2] = tone + rtTailLp2 * 0.22
        rtTailIdx2 = (rtTailIdx2 + 1) % tLen2

        let tailWet: Float = p.combOverrun ? 0.08 : 0.22
        tone = tone * (1.0 - tailWet * 0.35) + (rtTailLp1 + rtTailLp2) * 0.5 * tailWet

        // 车载低音炮次谐波
        rtSubPhase1 += Double(p.combSubFreq) * twoPiOverSr
        if rtSubPhase1 > 2.0 * Double.pi { rtSubPhase1 -= 2.0 * Double.pi }
        let sub2F = p.combSubFreq * 0.5 < 42 ? p.combSubFreq * 1.5 : p.combSubFreq * 0.5
        rtSubPhase2 += Double(sub2F) * twoPiOverSr
        if rtSubPhase2 > 2.0 * Double.pi { rtSubPhase2 -= 2.0 * Double.pi }
        let subSig = (Float(sin(rtSubPhase1)) + Float(sin(rtSubPhase2)) * 0.42) * rtCombSmoothSub

        // 涡轮增压 / 地狱猫 2.4L IHI 双螺杆真实“猫叫” / 进气声
        var auxSig: Float = 0
        if p.combTurboGain > 0.0005 {
            rtTurboPhase += Double(p.combTurboFreq) * twoPiOverSr
            if rtTurboPhase > 2.0 * Double.pi { rtTurboPhase -= 2.0 * Double.pi }
            // 柔和增压叶轮音 + 少量高频进气增压气流，告别刺耳纯正弦耳鸣
            let tAir = (nextRandFloat() * 2.0 - 1.0) * 0.35
            auxSig += (Float(sin(rtTurboPhase)) * 0.72 + tAir) * p.combTurboGain
        }

        // 平滑跟踪旁通阀猫叫增益（踩油门秒涌、松油干脆泄压归零）
        rtScSmoothGain += (p.combScGain - rtScSmoothGain) * 0.0025
        if rtScSmoothGain > 0.0005 {
            let scF = Double(max(100.0, min(1200.0, p.combScFreq)))
            rtScPhase1 += scF * twoPiOverSr
            if rtScPhase1 > 2.0 * Double.pi { rtScPhase1 -= 2.0 * Double.pi }
            // 双螺杆副转子极微失谐（×1.0035）营造真实金属咬合宽阔感，彻底去掉单调电子蜂鸣感
            rtScPhase2 += (scF * 1.0035) * twoPiOverSr
            if rtScPhase2 > 2.0 * Double.pi { rtScPhase2 -= 2.0 * Double.pi }

            // 1× 浑厚底色 (24%) + 2× 地狱猫标志性猫叫主峰 470~2050Hz (58%) + 3× 高转撕裂泛音 (18%)
            let sc1 = Float(sin(rtScPhase1)) * 0.24
            let sc2 = (Float(sin(rtScPhase1 * 2.0)) * 0.62 + Float(sin(rtScPhase2 * 2.0)) * 0.38) * 0.58
            let sc3 = Float(sin(rtScPhase1 * 3.0)) * 0.18

            // 跟踪 2× 主峰的带通机械进气涡流嘶嘶声（真实机械增压进气箱质感）
            let wAir = nextRandFloat() * 2.0 - 1.0
            let airCut = min(0.65, max(0.06, Float((2.0 * Double.pi * scF * 2.1) / srDouble)))
            rtScAirLp += airCut * (wAir - rtScAirLp)
            rtScAirHp += (airCut * 0.42) * (rtScAirLp - rtScAirHp)
            let scTurbulence = (rtScAirLp - rtScAirHp) * 0.22

            auxSig += (sc1 + sc2 + sc3 + scTurbulence) * rtScSmoothGain
        }
        if p.combIntakeGain > 0.001 {
            auxSig += (nextRandFloat() * 2.0 - 1.0) * p.combIntakeGain * 0.26
        }

        return tone * rtCombSmoothLevel * 0.68 + subSig + auxSig
    }

    @inline(__always)
    private func renderEvJetSample(p: NativeAudioFrameParams, cutAlpha: Float, srDouble: Double) -> Float {
        let fund = Double(p.jetFundHz)
        let twoPiOverSr = (2.0 * Double.pi) / srDouble
        var chord: Float = 0

        @inline(__always)
        func stepVoice(_ idx: Int, _ ratio: Double, _ weight: Float, _ addSecondHarm: Bool) {
            let f = min(1850.0, fund * ratio)
            var ph = rtJetPhases[idx] + f * twoPiOverSr
            if ph > 2.0 * Double.pi { ph -= 2.0 * Double.pi }
            rtJetPhases[idx] = ph
            let s = Float(sin(ph))
            let warm = addSecondHarm ? (s + 0.28 * Float(sin(ph * 2.0))) : s
            chord += warm * weight
        }

        stepVoice(0, Double(p.jetRatio0) * 0.996, 0.24, true)
        stepVoice(1, Double(p.jetRatio0) * 1.004, 0.24, true)
        stepVoice(2, Double(p.jetRatio1) * 0.997, 0.22, false)
        stepVoice(3, Double(p.jetRatio1) * 1.003, 0.20, false)
        stepVoice(4, Double(p.jetRatio2), 0.22, false)
        stepVoice(5, Double(p.jetRatio3) * 1.002, 0.14, false)

        rtJetLp1 += cutAlpha * (chord - rtJetLp1)
        rtJetLp2 += cutAlpha * (rtJetLp1 - rtJetLp2)

        let white = nextRandFloat() * 2.0 - 1.0
        rtPinkB0 = 0.99765 * rtPinkB0 + white * 0.0990460
        rtPinkB1 = 0.96300 * rtPinkB1 + white * 0.2965164
        rtPinkB2 = 0.57000 * rtPinkB2 + white * 1.0526913
        let pink = (rtPinkB0 + rtPinkB1 + rtPinkB2 + white * 0.1848) * 0.14
        rtJetNoiseLp += 0.045 * (pink - rtJetNoiseLp)
        rtJetAirLp += 0.12 * (pink - rtJetAirLp)
        rtJetAirHp += 0.03 * (rtJetAirLp - rtJetAirHp)
        let airBand = rtJetAirLp - rtJetAirHp

        rtJetSubPhaseA += Double(p.jetSubFreq) * twoPiOverSr
        if rtJetSubPhaseA > 2.0 * Double.pi { rtJetSubPhaseA -= 2.0 * Double.pi }
        rtJetSubPhaseB += Double(p.jetSubFreq + 0.4) * twoPiOverSr
        if rtJetSubPhaseB > 2.0 * Double.pi { rtJetSubPhaseB -= 2.0 * Double.pi }
        let subSig = (Float(sin(rtJetSubPhaseA)) + Float(sin(rtJetSubPhaseB)) * 0.45) * p.jetSubGain

        let total = rtJetLp2 * p.jetChordGain + rtJetNoiseLp * p.jetNoiseGain * 1.6 + airBand * p.jetAirGain * 1.4 + subSig
        return total * p.jetMasterGain
    }
}
