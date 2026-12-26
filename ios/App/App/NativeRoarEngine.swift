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

    mutating func setBandPass(freq: Float, q: Float, sr: Float) {
        let f = max(30.0, min(sr * 0.42, freq))
        let w0 = 2.0 * Float.pi * f / sr
        let cosW = cos(w0)
        let alpha = sin(w0) / (2.0 * max(0.2, q))
        let a0 = 1.0 + alpha
        b0 = alpha / a0
        b1 = 0
        b2 = -alpha / a0
        a1 = (-2.0 * cosW) / a0
        a2 = (1.0 - alpha) / a0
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
    var combColdBark: Float = 0
    var combCruiseCalm: Float = 0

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
    var banks: [Int] = []
    var roughness: Float = 0.24
    var width: Float = 1.15
    var maxTau: Float = 0.019
    var noise: Float = 0.22
    var crackle: Float = 0.5
    var direct: Float = 0.44
    var mech: Float = 0.05
    var dieselKnock: Float = 0.0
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
    var bank: Int = 0
    var age: Float = 0
    var tau: Float = 0.01
    var amp: Float = 0
    var noise: Float = 0
    var knock: Float = 0
    var crisp: Float = 0
    var kind: Int = 0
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

    // 缓存的采样包与真车回火放炮/拖拉机启动采样
    private var packCache: [String: LoadedSamplePack] = [:]
    private var popSamples: [[Float]] = []
    private var popSampleRates: [Double] = []
    private var tractorStarterSamples: [Float] = []
    private var tractorStarterRate: Double = 24000.0
    private var starterPackCache: [String: (samples: [Float], sr: Double)] = [:]
    // 排气管清脆金属共振峰 + 温暖尾喉微气流 + 非周期 OU 有机怠速游走
    private var rtCombMetalBp = BiquadFilter()
    private var rtCombAirBp = BiquadFilter()
    private var rtOuRpm: Float = 0
    private var rtOuSlow: Float = 0
    private var rtOuAmp: Float = 0
    private var rtOuCounter: Int = 0
    private var rtNextGurgle: Float = 0.08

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
    private var rtBanks = [Int](repeating: 0, count: 16)
    private var rtPulses = [PulseVoice](repeating: PulseVoice(), count: 16)
    private var rtPulseSlot: Int = 0
    private var rtKnockLp: Float = 0
    private var rtKnockHp: Float = 0
    private var rtPopDuckEnv: Float = 0 // 放炮主声瞬态闪避包络（0=正常，1=下压 45%）
    // S195 单缸卧式柴油拖拉机专属实时状态（5阶铸铁/铁皮模态共振器 + 直喷敲缸 + 齿轮室底声）
    private var rtDieselM0 = BiquadFilter()
    private var rtDieselM1 = BiquadFilter()
    private var rtDieselM2 = BiquadFilter()
    private var rtDieselM3 = BiquadFilter()
    private var rtDieselM4 = BiquadFilter()
    private var rtDieselAge: Float = 99
    private var rtDieselAmp: Float = 0
    private var rtDieselKnockAmp: Float = 0
    private var rtDieselOverrun: Bool = false
    private var rtDieselCycleRand: Float = 0.5
    private var rtDieselGovPhase: Float = 0
    private var rtDieselValveAge: Float = 99
    private var rtDieselIntakeAge: Float = 99
    private var rtDieselGearPhase: Float = 0
    private var rtDieselExhLp: Float = 0
    private var rtDieselAirLp: Float = 0
    private var rtDieselAirHp: Float = 0
    private var rtDieselGearLp: Float = 0
    private var rtDieselGearHp: Float = 0
    private var rtDieselWander: Float = 0
    private var rtDieselWanderTarget: Float = 0
    private var rtDieselWanderSteps: Int = 0
    private var rtDieselPipeBuf = [Float](repeating: 0, count: 512)
    private var rtDieselPipeLen: Int = 124
    private var rtDieselPipeIdx: Int = 0
    private var rtDieselPipeLp: Float = 0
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
    private var rtSubPhase1: Double = 0
    private var rtSubPhase2: Double = 0
    private var rtTurboPhase: Double = 0
    private var rtScPhase1: Double = 0
    private var rtScPhase2: Double = 0
    private var rtScAirLp: Float = 0
    private var rtScAirHp: Float = 0
    private var rtScSmoothGain: Float = 0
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
        rtDieselM0.reset(); rtDieselM0.setBandPass(freq: 118, q: 2.6, sr: srF)
        rtDieselM1.reset(); rtDieselM1.setBandPass(freq: 245, q: 3.2, sr: srF)
        rtDieselM2.reset(); rtDieselM2.setBandPass(freq: 540, q: 4.4, sr: srF)
        rtDieselM3.reset(); rtDieselM3.setBandPass(freq: 1120, q: 5.2, sr: srF)
        rtDieselM4.reset(); rtDieselM4.setBandPass(freq: 2050, q: 4.8, sr: srF)
        rtDieselPipeLen = max(32, min(511, Int(srF * 0.0026)))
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

    /// 真实短促干脆的涡轮泄压阀（0.15s "呲-嚓-嚓" 3连微颤振，彻底告别 0.42s 飞机降落长滑音！）
    func triggerBlowOff(strength: Float) {
        let sr = activeSampleRate
        let dur = 0.16
        let count = Int(sr * dur)
        var buf = [Float](repeating: 0, count: count)
        var bpLp: Float = 0
        var bpHp: Float = 0
        var rng: UInt32 = UInt32.random(in: 1...UInt32.max)
        for i in 0..<count {
            let t = Double(i) / sr
            rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5
            let w = (Float(rng & 0xFFFF) / 32768.0) - 1.0
            let freq: Float = 2600.0
            let a = min(0.75, max(0.08, (2.0 * Float.pi * freq) / Float(sr)))
            bpLp += a * (w - bpLp)
            bpHp += (a * 0.55) * (bpLp - bpHp)
            // 26Hz 短促 3 连气阀颤振包络 ("tss-ts-ts")，完全不像飞机下滑音
            let flutter = 0.55 + 0.45 * cos(2.0 * Double.pi * 26.0 * t)
            let env = Float(min(1.0, t / 0.008) * exp(-t / 0.052) * flutter)
            buf[i] = (bpLp - bpHp) * env * 1.15
        }
        enqueueOneShot(samples: buf, rate: 1.0, gain: max(0.05, min(0.38, strength)))
    }

    func playStarter(cylinders: Int, isTractor: Bool = false, gearHz: Double = 410.0, crankHz: Double = 7.2, crankSec: Double = 0.48, starterPackId: String? = nil) {
        if let sid = starterPackId, !sid.isEmpty {
            if let cached = starterPackCache[sid], !cached.samples.isEmpty {
                enqueueOneShot(samples: cached.samples, rate: cached.sr / activeSampleRate, gain: 0.90)
                return
            }
            if let url = Bundle.main.resourceURL?.appendingPathComponent("public/samples/starters/\(sid).wav"),
               let (pcm, sr) = readMonoFloatWav(url: url), !pcm.isEmpty {
                starterPackCache[sid] = (samples: pcm, sr: sr)
                enqueueOneShot(samples: pcm, rate: sr / activeSampleRate, gain: 0.90)
                return
            }
        }
        if isTractor && !tractorStarterSamples.isEmpty {
            let adjRate = tractorStarterRate / activeSampleRate
            enqueueOneShot(samples: tractorStarterSamples, rate: adjRate, gain: 0.92)
            return
        }
        let sr = activeSampleRate
        let srF = Float(sr)
        let tailSec = 0.12
        let totalDur = crankSec + tailSec
        let count = Int(sr * totalDur)
        var buf = [Float](repeating: 0, count: count)

        var toothBp = BiquadFilter(); toothBp.setBandPass(freq: Float(gearHz * 2.1), q: 1.1, sr: srF)
        var bodyBp = BiquadFilter(); bodyBp.setBandPass(freq: Float(gearHz * 0.92), q: 1.0, sr: srF)
        var brushBp = BiquadFilter(); brushBp.setBandPass(freq: 2850.0, q: 0.9, sr: srF)
        var compLp = BiquadFilter(); compLp.setLowPass(freq: 260.0, q: 0.85, sr: srF)
        var clickHp = BiquadFilter(); clickHp.setHighPass(freq: 900.0, q: 0.7, sr: srF)
        var outHp = BiquadFilter(); outHp.setHighPass(freq: 65.0, q: 0.7, sr: srF)

        var gearPh = 0.0
        var beatPh = 0.0
        var lastBeat = -1
        var beatEnv: Float = 0
        var beatRand: Float = 1.0
        let aBeatDecay = Float(exp(-1.0 / (sr * 0.036)))
        var rng: UInt32 = 0x9E3779B9 ^ UInt32(cylinders * 195)

        for i in 0..<count {
            let t = Double(i) / sr
            let inTail = t >= crankSec
            let tailT = max(0.0, t - crankSec)

            let compLobe = 0.5 + 0.5 * cos(beatPh)
            let compSharp = pow(compLobe, 2.4)
            let speedMul = inTail
                ? (1.0 + 0.35 * min(1.0, tailT / 0.05))
                : (0.82 + 0.18 * min(1.0, t / 0.04)) * (1.0 - 0.095 * compSharp)

            beatPh += (2.0 * Double.pi * crankHz * speedMul) / sr
            gearPh += (2.0 * Double.pi * gearHz * speedMul) / sr

            let bIdx = Int(beatPh / (2.0 * Double.pi))
            if !inTail && bIdx != lastBeat {
                lastBeat = bIdx
                rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5
                beatEnv = 0.84 + 0.16 * Float(rng & 0xFFFF) / 65536.0
                rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5
                beatRand = 0.90 + 0.10 * Float(rng & 0xFFFF) / 65536.0
            }
            beatEnv *= aBeatDecay

            rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5
            let w = (Float(rng & 0xFFFF) / 32768.0) - 1.0
            rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5
            let w2 = (Float(rng & 0xFFFF) / 32768.0) - 1.0

            let sol = clickHp.process((w * 0.9 + w2 * 0.5) * Float(exp(-t / 0.0045))) * 0.75
            let saw = Float(gearPh.truncatingRemainder(dividingBy: 2.0 * Double.pi) / Double.pi) - 1.0
            let toothExc = (saw * 0.48 + w * 0.52) * (0.32 + 0.68 * beatEnv) * beatRand
            let gearSig = toothBp.process(toothExc) * 0.95 + bodyBp.process(toothExc) * 0.65
            let brushSig = brushBp.process(w2 * (0.28 + 0.72 * beatEnv) * beatRand) * 0.42
            let compSig = compLp.process((w * 0.75 + Float(sin(beatPh)) * 0.45) * beatEnv) * 0.95

            let env = Float(min(1.0, t / 0.004) * (inTail ? exp(-tailT / 0.038) : 1.0))
            let raw = outHp.process((gearSig + brushSig + compSig) * env + sol)
            buf[i] = tanh(raw * 1.45) * 0.78
        }
        enqueueOneShot(samples: buf, rate: 1.0, gain: 0.64)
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
            let tractorStarterUrl = Bundle.main.resourceURL?.appendingPathComponent("public/samples/tractor_195/starter.wav")
            var tSamples: [Float] = []
            var tRate: Double = 24000.0
            if let tUrl = tractorStarterUrl, let (pcm, sr) = self.readMonoFloatWav(url: tUrl) {
                tSamples = pcm
                tRate = sr
            }
            DispatchQueue.main.async {
                self.popSamples = loadedSamples
                self.popSampleRates = loadedRates
                self.tractorStarterSamples = tSamples
                self.tractorStarterRate = tRate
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
                if i < rtCombSpec.banks.count {
                    rtBanks[i] = rtCombSpec.banks[i] != 0 ? 1 : 0
                } else {
                    rtBanks[i] = cyl >= 6 ? (i & 1) : 0
                }
            }
            rtPipe1Len = max(16, min(4095, Int(((2.0 * rtCombSpec.pipeLen1) / 480.0) * srFloat)))
            rtPipe2Len = max(16, min(4095, Int(((2.0 * rtCombSpec.pipeLen2) / 480.0) * srFloat)))
            rtCombBodyEq.setPeaking(freq: rtCombSpec.bodyFreq, q: 1.1, gainDb: rtCombSpec.bodyGain, sr: srFloat)
            rtCombThroatEq.setPeaking(freq: rtCombSpec.throatFreq, q: 1.4, gainDb: rtCombSpec.throatGain, sr: srFloat)
            rtCombMidScoop.setPeaking(freq: 860, q: 0.85, gainDb: rtCombSpec.dieselKnock > 0.1 ? 1.5 : -2.8, sr: srFloat)
            rtCombHp.setHighPass(freq: rtCombSpec.dieselKnock > 0.1 ? 38 : 68, q: 0.7, sr: srFloat)
            let metalHz: Float = cyl >= 10 ? 1950 : (cyl == 8 && rtCombSpec.roughness < 0.3 ? 1720 : (cyl == 8 ? 1080 : (cyl == 6 && rtCombSpec.width < 0.98 ? 1650 : 1380)))
            let airHz: Float = cyl >= 10 ? 840 : (cyl == 8 ? 460 : 600)
            rtCombMetalBp.reset(); rtCombMetalBp.setBandPass(freq: metalHz, q: 1.35, sr: srFloat)
            rtCombAirBp.reset(); rtCombAirBp.setBandPass(freq: airHz, q: 0.85, sr: srFloat)
            rtDieselM0.setBandPass(freq: 118, q: 2.6, sr: srFloat)
            rtDieselM1.setBandPass(freq: 245, q: 3.2, sr: srFloat)
            rtDieselM2.setBandPass(freq: 540, q: 4.4, sr: srFloat)
            rtDieselM3.setBandPass(freq: 1120, q: 5.2, sr: srFloat)
            rtDieselM4.setBandPass(freq: 2050, q: 4.8, sr: srFloat)
            rtDieselPipeLen = max(32, min(511, Int(srFloat * 0.0026)))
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
                let targetBlend: Float = pack.packId == "tractor_195"
                    ? (p.sampleOverrun ? 0.14 : 1.0)
                    : (p.sampleOverrun ? 0.78 : max(0.86, min(0.98, 0.86 + p.sampleLoad * 0.12)))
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
        let isDiesel = rtCombSpec.dieselKnock > 0.1
        let combRpm = max(0, p.combRpm)
        let combDTheta = (combRpm / 60.0) * 360.0 * dt
        let combBaseTau = isDiesel
            ? max(0.0055, min(0.028, (rtCombSpec.width * 24.0) / max(combRpm, 350.0)))
            : max(0.00085, min(rtCombSpec.maxTau, (rtCombSpec.width * 138.0) / (max(combRpm, 280.0) * Float(combCyl))))
        let combWarmAlpha = isDiesel
            ? min(0.75, 0.38 + p.combLoad * 0.25)
            : min(0.65, 0.16 + p.combLoad * 0.24 + min(1.0, combRpm / 7000.0) * 0.22)
        let combTargetLvl: Float = (p.mode == .combustion && p.running) ? min(1.45, p.combLevel) : 0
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

                            // 2. 叠加独立纯净特效声（回火放炮 / 起动马达 / BOV / 开机和弦）+ 放炮主声瞬态闪避（Ducking）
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

                            let absFx = abs(fxSample)
                            if absFx > 0.14 {
                                rtPopDuckEnv += (min(1.0, absFx * 1.4) - rtPopDuckEnv) * 0.015
                            } else {
                                rtPopDuckEnv *= 0.9992
                            }
                            let duckedBus = busAfterSpeed * (1.0 - rtPopDuckEnv * 0.45)

                            // 3. 提升母带净空（1.34x）让车内总响度与音乐 App 齐平，再由 0.88 透明砖墙限幅器兜底绝不破音！
                            let boosted = (duckedBus + fxSample * 0.78) * 1.34 * rtSmoothMasterVol
                            let absBoosted = abs(boosted)
                            rtLimiterEnv += (absBoosted > rtLimiterEnv ? limAttack : limRelease) * (absBoosted - rtLimiterEnv)
                            let limThresh: Float = 0.88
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

        let isDiesel = rtCombSpec.dieselKnock > 0.1
        if isDiesel {
            // 真实常柴/东方红 S195 单缸柴油机物理合成（纯冲击+5阶铸铁/铁皮模态共振器+机械齿轮底声，0 电子鼓滑频！）
            let idleFactor = max(0.0, 1.0 - (p.combRpm - 650.0) / 700.0)
            rtDieselGovPhase += dt * (2.4 + 0.8 * idleFactor) * 2.0 * Float.pi
            rtDieselWanderSteps -= 1
            if rtDieselWanderSteps <= 0 {
                rtDieselWanderTarget = nextRandFloat() * 2.0 - 1.0
                rtDieselWanderSteps = Int(srDouble * 0.14)
            }
            rtDieselWander += 0.0012 * (rtDieselWanderTarget - rtDieselWander)
            let effRpm = max(240.0, p.combRpm * (1.0 + idleFactor * (0.032 * sin(rtDieselGovPhase) + 0.028 * rtDieselWander)))
            let ddTheta = (effRpm / 60.0) * 360.0 * dt
            let prevT = rtTheta
            var nextT = prevT + ddTheta
            let wrappedT = nextT >= 720.0
            if wrappedT {
                nextT -= 720.0
                rtDieselAge = 0
                rtDieselCycleRand = nextRandFloat()
                rtDieselOverrun = p.combOverrun
                let r: Float = 0.86 + 0.28 * rtDieselCycleRand
                rtDieselAmp = (p.combOverrun ? 0.62 : (0.82 + 0.56 * p.combLoad)) * r
                rtDieselKnockAmp = (p.combOverrun ? 0.14 : (0.78 + 0.72 * p.combLoad)) * (0.84 + 0.32 * nextRandFloat())
            }
            if prevT < 260.0 && nextT >= 260.0 {
                rtDieselValveAge = 0
            }
            if prevT < 440.0 && nextT >= 440.0 {
                rtDieselIntakeAge = 0
            }
            rtTheta = nextT

            let w = nextRandFloat() * 2.0 - 1.0
            var exciterKnock: Float = 0
            var exciterExhaust: Float = 0

            if rtDieselAge < 0.11 {
                let t = rtDieselAge
                let spScale = max(0.5, min(1.05, 850.0 / max(650.0, p.combRpm)))
                let k1 = exp(-t / 0.00095) * (1.0 - exp(-t / 0.00012))
                let t2 = t - 0.0019
                let k2: Float = t2 > 0 ? exp(-t2 / 0.0018) * (1.0 - exp(-t2 / 0.00018)) : 0
                exciterKnock += (k1 * 1.15 + k2 * 1.65) * (0.55 + 0.85 * w) * rtDieselKnockAmp

                let tau = (rtDieselOverrun ? 0.0068 : 0.0086) * spScale
                let x = t / tau
                let pWave: Float = x < 14.0 ? (x * exp(1.0 - x) - 0.38 * (x * 0.42) * exp(1.0 - x * 0.42)) : 0
                let barkNoise = w * exp(-t / (0.022 * spScale)) * (1.0 - exp(-t / 0.0012))
                exciterExhaust += (pWave * 1.45 + barkNoise * (rtDieselOverrun ? 0.45 : 0.85)) * rtDieselAmp
                rtDieselAge += dt
            }

            if rtDieselValveAge < 0.018 {
                let vt = rtDieselValveAge
                exciterKnock += (0.4 + 0.6 * w) * exp(-vt / 0.0032) * (0.28 + 0.16 * p.combLoad)
                rtDieselValveAge += dt
            }

            var intakeSig: Float = 0
            if rtDieselIntakeAge < 0.065 {
                let it = rtDieselIntakeAge
                let iEnv = sin(min(Float.pi, (it / 0.065) * Float.pi))
                rtDieselAirLp += 0.24 * (w - rtDieselAirLp)
                rtDieselAirHp += 0.04 * (rtDieselAirLp - rtDieselAirHp)
                intakeSig = (rtDieselAirLp - rtDieselAirHp) * iEnv * (0.22 + 0.24 * p.combLoad)
                rtDieselIntakeAge += dt
            }

            let rpmNorm = max(0.0, min(1.0, (effRpm - 550.0) / 1850.0))
            rtDieselGearPhase += ((effRpm / 60.0) * 14.0 * 2.0 * Float.pi) * dt
            if rtDieselGearPhase > 2.0 * Float.pi { rtDieselGearPhase -= 2.0 * Float.pi }
            rtDieselGearLp += (0.14 + 0.16 * rpmNorm) * (w - rtDieselGearLp)
            rtDieselGearHp += 0.025 * (rtDieselGearLp - rtDieselGearHp)
            let mechBed = ((rtDieselGearLp - rtDieselGearHp) * (0.72 + 0.28 * sin(rtDieselGearPhase)) + 0.12 * sin(rtDieselGearPhase * 2.0)) * (0.20 + 0.22 * rpmNorm)

            let m0 = rtDieselM0.process(exciterExhaust) * 2.15
            let m1 = rtDieselM1.process(exciterExhaust + exciterKnock * 0.4) * 1.45
            let m2 = rtDieselM2.process(exciterKnock * 0.85 + exciterExhaust * 0.45) * 1.35
            let m3 = rtDieselM3.process(exciterKnock * 1.15) * 1.65
            let m4 = rtDieselM4.process(exciterKnock * 0.9) * 0.95

            rtDieselExhLp += 0.12 * (exciterExhaust - rtDieselExhLp)
            let body = rtDieselExhLp * 1.35 + m0 + m1 + m2 + m3 + m4 + intakeSig + mechBed

            let dDel = rtDieselPipeBuf[rtDieselPipeIdx]
            rtDieselPipeLp = dDel * 0.48 + rtDieselPipeLp * 0.52
            rtDieselPipeBuf[rtDieselPipeIdx] = body + rtDieselPipeLp * 0.28
            rtDieselPipeIdx = (rtDieselPipeIdx + 1) % rtDieselPipeLen
            let dMixed = body * 0.76 + rtDieselPipeLp * 0.34
            let dShaped = tanh(dMixed * 0.92)
            let dDcY = dShaped - rtDcX1 + 0.996 * rtDcY1
            rtDcX1 = dShaped
            rtDcY1 = dDcY
            var dTone = rtCombLp.process(dDcY * 0.96)
            dTone = rtCombBodyEq.process(dTone)
            dTone = rtCombThroatEq.process(dTone)
            dTone = rtCombHp.process(dTone)
            return dTone * rtCombSmoothLevel * 0.95
        }

        // 双时间尺度 Ornstein-Uhlenbeck 非周期自然随机游走（消除怠速固定节奏！）
        rtOuCounter += 1
        if rtOuCounter >= 32 {
            rtOuCounter = 0
            let stepDt = dt * 32.0
            let sqrtDt = sqrt(stepDt)
            let n1 = (nextRandFloat() + nextRandFloat() + nextRandFloat() - 1.5) * 1.15
            let n2 = (nextRandFloat() + nextRandFloat() + nextRandFloat() - 1.5) * 1.15
            let n3 = (nextRandFloat() + nextRandFloat() + nextRandFloat() - 1.5) * 1.15
            let wanderDepth: Float = rtCombSpec.roughness >= 0.36 ? 28.0 : 20.0
            rtOuRpm = max(-42.0, min(42.0, rtOuRpm + (-rtOuRpm / 0.26) * stepDt + n1 * sqrtDt * wanderDepth))
            rtOuSlow = max(-28.0, min(28.0, rtOuSlow + (-rtOuSlow / 1.5) * stepDt + n2 * sqrtDt * (wanderDepth * 0.65)))
            rtOuAmp = max(-0.28, min(0.28, rtOuAmp + (-rtOuAmp / 0.36) * stepDt + n3 * sqrtDt * 0.24))
        }
        let coldBark = max(0.0, min(1.0, p.combColdBark))
        let idleOuBlend = max(0.0, min(1.0, 1.0 - (p.combRpm - 1050.0) / 550.0)) * (1.0 - coldBark * 0.65)
        let effCombRpm = max(120.0, p.combRpm + (rtOuRpm + rtOuSlow) * idleOuBlend)
        let effDTheta = (effCombRpm / 60.0) * 360.0 * dt
        let prevThetaComb = rtTheta
        var nextThetaComb = prevThetaComb + effDTheta
        let wrappedComb = nextThetaComb >= 720.0
        if wrappedComb { nextThetaComb -= 720.0 }

        for c in 0..<cyl {
            let fireAngle = rtAngles[c]
            let crossed = wrappedComb
                ? (fireAngle >= prevThetaComb || fireAngle < nextThetaComb)
                : (fireAngle >= prevThetaComb && fireAngle < nextThetaComb)
            if crossed {
                let isIdleZone = p.combRpm < 1450 && p.combLoad < 0.32 && !p.combOverrun
                let idleRoughBoost: Float = isIdleZone ? (rtCombSpec.roughness >= 0.34 ? 1.1 : 0.72) : 0.28
                var jitter = 1.0 + (nextRandFloat() - 0.5) * rtCombSpec.roughness * idleRoughBoost + rtOuAmp * 0.52 * idleOuBlend
                if isIdleZone && rtCombSpec.roughness >= 0.38 && nextRandFloat() < 0.22 {
                    jitter *= 1.28
                }
                let tauJitter: Float = isIdleZone ? (0.86 + nextRandFloat() * 0.28) : 1.0
                let gBase = rtCombSpec.gains.isEmpty ? 1.0 : rtCombSpec.gains[c % rtCombSpec.gains.count]
                let cylGain = gBase * jitter
                let slot = rtPulseSlot
                rtPulseSlot = (slot + 1) % 16
                let bank = rtBanks[c]

                if p.combOverrun {
                    let pat: Float = (c & 1) == 0 ? (cyl >= 10 ? 1.08 : 1.12) : (cyl >= 10 ? 0.80 : 0.70)
                    let pw: Float = pat * 0.68
                    let tauMul: Float = pat > 0.9 ? 0.74 : 0.92
                    rtPulses[slot] = PulseVoice(active: true, bank: bank, age: 0, tau: baseTau * tauMul, amp: cylGain * pw, noise: 0, knock: 0, crisp: 0, kind: 1)
                } else {
                    let amp = cylGain * (0.64 + 0.76 * p.combLoad)
                    let tauScale: Float = ((isIdleZone && cyl >= 8 && rtCombSpec.roughness < 0.3) ? 0.84 : (1.12 - 0.22 * p.combLoad)) * tauJitter
                    let tau = baseTau * tauScale
                    let noiseAmt = rtCombSpec.noise * (0.35 + 0.55 * p.combLoad)
                    let crispScale: Float = cyl >= 10 ? 1.15 : (cyl == 6 && rtCombSpec.width < 0.98 ? 1.08 : 0.95)
                    let crispAmt: Float = coldBark > 0.05 ? crispScale * coldBark * 0.75 : 0
                    rtPulses[slot] = PulseVoice(active: true, bank: bank, age: 0, tau: tau, amp: amp, noise: noiseAmt, knock: 0, crisp: crispAmt, kind: 0)
                }
                if rtCombSpec.mech > 0 {
                    rtMechEnv = min(1.0, rtMechEnv + (isIdleZone ? 0.46 : 0.28) * rtCombSpec.mech)
                }
            }
        }

        if p.combOverrun && p.combRpm > 2050.0 {
            rtNextGurgle -= dt
            if rtNextGurgle <= 0 {
                let rpmF = min(1.0, (p.combRpm - 2050.0) / 5000.0)
                let cluster = nextRandFloat() < 0.45
                rtNextGurgle = cluster
                    ? (0.055 + nextRandFloat() * 0.055)
                    : ((0.14 + nextRandFloat() * 0.20) * (1.15 - 0.40 * rpmF))
                let gScale: Float = (p.combPopsEnabled ? 0.92 : 0.48) * max(0.45, rtCombSpec.crackle)
                let gSlot = rtPulseSlot
                rtPulseSlot = (gSlot + 1) % 16
                rtPulses[gSlot] = PulseVoice(
                    active: true,
                    bank: nextRandFloat() < 0.5 ? 0 : 1,
                    age: 0,
                    tau: 0.0028 + nextRandFloat() * 0.0024,
                    amp: (0.62 + nextRandFloat() * 0.65) * gScale * (0.45 + 0.55 * rpmF),
                    noise: 0,
                    knock: 0,
                    crisp: 0,
                    kind: 2
                )
            }
        } else {
            rtNextGurgle = 0.07
        }
        rtTheta = nextThetaComb

        var bankL: Float = 0
        var bankR: Float = 0
        var crispSum: Float = 0
        let wNoise = nextRandFloat() * 2.0 - 1.0
        for i in 0..<16 {
            if !rtPulses[i].active { continue }
            let age = rtPulses[i].age
            let x = age / rtPulses[i].tau
            if x > 14.0 {
                rtPulses[i].active = false
                continue
            }
            let kind = rtPulses[i].kind
            var val: Float = 0
            if kind == 1 {
                let e1 = x * exp(1.0 - x)
                let x2 = x * 0.48
                let rawP = e1 - 0.55 * x2 * exp(1.0 - x2)
                val = rtPulses[i].amp * (rawP + 0.22 * rawP * abs(rawP))
            } else if kind == 2 {
                let e1 = x * exp(1.0 - x)
                let x3 = x * 0.35
                val = rtPulses[i].amp * (e1 - 0.35 * x3 * exp(1.0 - x3))
            } else {
                let e1 = x * exp(1.0 - x)
                let x3 = x * 0.36
                let e2 = 0.43 * x3 * exp(1.0 - x3)
                let nTerm: Float = rtPulses[i].noise > 0.001 ? (0.24 * wNoise * exp(-x * 0.75) * rtPulses[i].noise) : 0
                val = rtPulses[i].amp * (e1 - e2 + nTerm)
            }
            if rtPulses[i].bank != 0 { bankR += val } else { bankL += val }

            if age < 0.005 && rtPulses[i].crisp > 0.01 {
                crispSum += rtPulses[i].crisp * exp(-age / 0.0013) * (1.0 - exp(-age / 0.00025))
            }
            rtPulses[i].age = age + dt
        }

        var s: Float = bankL + bankR

        if !p.combOverrun && rtMechEnv > 0.0001 {
            s += wNoise * rtMechEnv * 0.08
            rtMechEnv *= 0.996
        } else if p.combOverrun {
            rtMechEnv *= 0.99
        }

        let fbScale: Float = p.combOverrun ? 0.62 : 1.0
        let inPipe1: Float = cyl >= 4 ? (bankL + bankR * 0.38) : s
        let inPipe2: Float = cyl >= 4 ? (bankR + bankL * 0.38) : s
        let d1 = rtPipe1Buf[rtPipe1Idx]
        rtPipe1Lp = d1 * 0.48 + rtPipe1Lp * 0.52
        rtPipe1Buf[rtPipe1Idx] = inPipe1 + rtPipe1Lp * rtCombSpec.pipeFb1 * fbScale
        rtPipe1Idx = (rtPipe1Idx + 1) % rtPipe1Len

        let d2 = rtPipe2Buf[rtPipe2Idx]
        rtPipe2Lp = d2 * 0.48 + rtPipe2Lp * 0.52
        rtPipe2Buf[rtPipe2Idx] = inPipe2 + rtPipe2Lp * rtCombSpec.pipeFb2 * fbScale
        rtPipe2Idx = (rtPipe2Idx + 1) % rtPipe2Len

        let combSum = (rtPipe1Lp + rtPipe2Lp) * (cyl >= 4 ? 0.65 : 0.5)
        let effDirect: Float = p.combOverrun ? min(0.66, rtCombSpec.direct + 0.14) : rtCombSpec.direct
        let metalSig: Float = crispSum > 0.0001 ? rtCombMetalBp.process(crispSum) * 0.26 : 0
        let mixed = effDirect * s + combSum * (1.22 - effDirect * 0.40) + metalSig
        let curAlpha = p.combOverrun ? min(0.60, max(0.42, warmAlpha)) : min(0.68, warmAlpha + coldBark * 0.22)
        rtWarmLp += curAlpha * (mixed - rtWarmLp)
        let shaped = tanh((rtWarmLp + 0.08 * rtWarmLp * rtWarmLp) * (p.combOverrun ? 1.26 : 1.18)) * 0.72

        // DC Blocker
        let dcY = shaped - rtDcX1 + 0.995 * rtDcY1
        rtDcX1 = shaped
        rtDcY1 = dcY

        // 低转怠速区压低恒定正弦振荡器（彻底消灭电子蜂鸣底噪！），踩油门拉高转后自然平滑渐入
        let firingHz = Double(max(12.0, (p.combRpm / 120.0) * Float(cyl)))
        let twoPiOverSr = (2.0 * Double.pi) / srDouble
        rtHarmPhaseA += firingHz * twoPiOverSr
        if rtHarmPhaseA > 2.0 * Double.pi { rtHarmPhaseA -= 2.0 * Double.pi }
        rtHarmPhaseB += (firingHz * 1.004) * twoPiOverSr
        if rtHarmPhaseB > 2.0 * Double.pi { rtHarmPhaseB -= 2.0 * Double.pi }

        let highRoll = max(0.35, min(1.0, 1.38 - rtCombSpec.rolloff * 0.58))
        let lowRpmHarmDamp = max(0.02, min(1.0, (p.combRpm - 1100.0) / 1400.0))
        let cruiseHarmDamp = max(0.04, 1.0 - p.combCruiseCalm * 0.96)
        let harmMix: Float = p.combOverrun ? 0.0 : (0.20 * lowRpmHarmDamp * cruiseHarmDamp)
        let h10 = Float(sin(rtHarmPhaseA)) * 0.56 + Float(sin(rtHarmPhaseB)) * 0.25
        let h20 = Float(sin(rtHarmPhaseA * 2.0)) * (0.28 * highRoll)
        let harmSig = (h10 + h20) * harmMix

        // 完整 5 级排气音色链（还原 v1.4.1 紧致干脆无桶感的经典宝马 M5 声场）
        var tone = rtCombLp.process(dcY + harmSig)
        tone = rtCombBodyEq.process(tone)
        tone = rtCombThroatEq.process(tone)
        tone = rtCombMidScoop.process(tone)
        tone = rtCombHp.process(tone)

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
            // 真实 22.5 阶纯净金属猫啸基频（375Hz → 2450Hz）+ 极轻 3/4 次谐波 + 2× 高频泛音
            let scF = Double(max(100.0, min(3200.0, p.combScFreq)))
            rtScPhase1 += scF * twoPiOverSr
            if rtScPhase1 > 2.0 * Double.pi { rtScPhase1 -= 2.0 * Double.pi }
            rtScPhase2 += (scF * 1.003) * twoPiOverSr
            if rtScPhase2 > 2.0 * Double.pi { rtScPhase2 -= 2.0 * Double.pi }

            let scBase = Float(sin(rtScPhase1)) + Float(sin(rtScPhase1 * 3.0)) * 0.08 + Float(sin(rtScPhase1 * 4.0)) * 0.025
            let sc2 = Float(sin(rtScPhase1 * 2.0)) * 0.22 + Float(sin(rtScPhase2)) * 0.08

            auxSig += (scBase + sc2) * rtScSmoothGain * 1.35
        }
        if p.combIntakeGain > 0.001 {
            auxSig += (nextRandFloat() * 2.0 - 1.0) * p.combIntakeGain * 0.26
        }

        return tone * rtCombSmoothLevel * 0.82 + subSig + auxSig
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
