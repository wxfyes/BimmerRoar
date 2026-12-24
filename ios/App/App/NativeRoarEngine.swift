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

// MARK: - 宝马 i3 原生高保真声浪引擎（完全脱离 WKWebView，锁屏/后台/CarPlay/汽水音乐 100% 稳定混音）
final class NativeRoarEngine {

    static let shared = NativeRoarEngine()

    private let engine = AVAudioEngine()
    private var sourceNode: AVAudioSourceNode?
    private let eqNode = AVAudioUnitEQ(numberOfBands: 4)
    private let engineSampleRate: Double = 48000.0
    private var graphBuilt = false
    private var isEngineRunning = false

    private let stateLock = RealtimeLock()
    private let loadQueue = DispatchQueue(label: "com.bimmer.roar.sampleload", qos: .userInitiated)

    // 缓存的采样包与真车回火放炮采样
    private var packCache: [String: LoadedSamplePack] = [:]
    private var popSamples: [[Float]] = []
    private var popSampleRates: [Double] = []
    private var popsLoaded = false

    // 主线程写入、音频线程 tryLock 读取的共享目标状态
    private var sharedParams = NativeAudioFrameParams()
    private var sharedPack: LoadedSamplePack?
    private var sharedPackGeneration: Int = 0
    private var sharedCombSpec = CombustionPresetSpec()
    private var sharedCombGeneration: Int = 0
    private var pendingOneShots: [(samples: [Float], rate: Double, gain: Float)] = []

    // 以下状态仅由音频实时渲染线程独占访问（无锁零开销）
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

    // 物理逐缸引擎实时状态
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
    private var rtSubPhase1: Double = 0
    private var rtSubPhase2: Double = 0
    private var rtTurboPhase: Double = 0
    private var rtScPhase: Double = 0
    private var rtCombLpState: Float = 0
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

    // 单次音效池 & 伪随机数状态
    private var rtOneShots = [OneShotVoice](repeating: OneShotVoice(), count: 8)
    private var rtOneShotSlot: Int = 0
    private var rtRng: UInt32 = 0x12345678

    // EQ 节流状态（主线程调用）
    private var lastEqHp: Float = -1
    private var lastEqLowShelf: Float = -99
    private var lastEqPresence: Float = -99
    private var lastEqCutoff: Float = -1

    private init() {
        preloadRealPopsAsync()
    }

    // MARK: - 构建固定音频图（仅一次，永不重建，彻底杜绝切换咔哒声）
    private func buildGraphIfNeeded() {
        if graphBuilt { return }

        guard let format = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: engineSampleRate,
            channels: 1,
            interleaved: false
        ) else { return }

        let src = AVAudioSourceNode(format: format) { [weak self] _, _, frameCount, audioBufferList -> OSStatus in
            guard let self = self else { return noErr }
            self.renderAudio(frameCount: Int(frameCount), audioBufferList: audioBufferList)
            return noErr
        }
        sourceNode = src

        // 配置 4 段 EQ（复刻 SampleEngine.ts 经典宝马座舱去闷曲线）
        let hp = eqNode.bands[0]
        hp.filterType = .highPass
        hp.frequency = 78
        hp.bandwidth = 0.7
        hp.bypass = false

        let lowShelf = eqNode.bands[1]
        lowShelf.filterType = .lowShelf
        lowShelf.frequency = 135
        lowShelf.gain = 0
        lowShelf.bypass = false

        let presence = eqNode.bands[2]
        presence.filterType = .parametric
        presence.frequency = 1650
        presence.bandwidth = 1.0
        presence.gain = 1.8
        presence.bypass = false

        let lp = eqNode.bands[3]
        lp.filterType = .lowPass
        lp.frequency = 8800
        lp.bandwidth = 0.7
        lp.bypass = false

        engine.attach(src)
        engine.attach(eqNode)
        engine.connect(src, to: eqNode, format: format)
        engine.connect(eqNode, to: engine.mainMixerNode, format: format)
        engine.mainMixerNode.outputVolume = 1.0
        engine.prepare()

        graphBuilt = true
    }

    // MARK: - 启停控制
    func start() {
        buildGraphIfNeeded()
        stateLock.lock()
        sharedParams.running = true
        stateLock.unlock()

        if !engine.isRunning {
            do {
                try engine.start()
                isEngineRunning = true
            } catch {
                print("NativeRoarEngine start error: \(error)")
                rebuildAndRestart()
            }
        } else {
            isEngineRunning = true
        }
    }

    func ensureRunningIfActive() {
        stateLock.lock()
        let shouldRun = sharedParams.running
        stateLock.unlock()

        guard shouldRun else { return }
        buildGraphIfNeeded()
        if !engine.isRunning {
            do {
                try engine.start()
                isEngineRunning = true
            } catch {
                print("NativeRoarEngine resume error: \(error)")
                rebuildAndRestart()
            }
        }
    }

    func stop() {
        stateLock.lock()
        sharedParams.running = false
        sharedParams.masterVolume = 0
        sharedParams.sampleLevel = 0
        sharedParams.combLevel = 0
        sharedParams.jetMasterGain = 0
        stateLock.unlock()

        // 延后 120ms 暂停底层 AVAudioEngine，让音频平滑淡出归 0 避免断电咔哒声
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { [weak self] in
            guard let self = self else { return }
            self.stateLock.lock()
            let stillStopped = !self.sharedParams.running
            self.stateLock.unlock()
            if stillStopped && self.engine.isRunning {
                self.engine.pause()
                self.isEngineRunning = false
            }
        }
    }

    func handleMediaServicesReset() {
        stateLock.lock()
        let wasRunning = sharedParams.running
        stateLock.unlock()

        if engine.isRunning {
            engine.stop()
        }
        engine.reset()
        graphBuilt = false
        sourceNode = nil
        isEngineRunning = false

        if wasRunning {
            start()
        }
    }

    private func rebuildAndRestart() {
        if engine.isRunning {
            engine.stop()
        }
        engine.reset()
        graphBuilt = false
        sourceNode = nil
        buildGraphIfNeeded()
        do {
            try engine.start()
            isEngineRunning = true
        } catch {
            print("NativeRoarEngine rebuild start error: \(error)")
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

    // MARK: - 高频实时帧更新（由 JS 50Hz / 锁屏原生 20Hz 调用）
    func updateFrame(_ params: NativeAudioFrameParams) {
        stateLock.lock()
        let wasRunning = sharedParams.running
        sharedParams = params
        sharedParams.running = wasRunning && params.running
        stateLock.unlock()

        // 按需平滑更新 EQ 参数（避免无意义重复赋值）
        if params.mode == .sample {
            updateEQ(
                hp: params.sampleHighpassHz,
                lowShelf: params.sampleLowShelfDb,
                presence: params.samplePresenceDb,
                cutoff: params.sampleCutoffHz
            )
        } else if params.mode == .combustion {
            updateEQ(
                hp: 52,
                lowShelf: 1.5,
                presence: 0.5,
                cutoff: max(550, min(7200, params.combCutoffHz))
            )
        } else if params.mode == .evJet {
            updateEQ(
                hp: 36,
                lowShelf: 2.0,
                presence: 1.0,
                cutoff: max(260, min(4200, params.jetCutoffHz * 1.45))
            )
        }
    }

    private func updateEQ(hp: Float, lowShelf: Float, presence: Float, cutoff: Float) {
        let clampedHp = max(25, min(200, hp))
        let clampedLs = max(-6, min(6, lowShelf))
        let clampedPr = max(-6, min(6, presence))
        let clampedCut = max(260, min(10000, cutoff))

        if abs(clampedHp - lastEqHp) > 0.5 {
            eqNode.bands[0].frequency = clampedHp
            lastEqHp = clampedHp
        }
        if abs(clampedLs - lastEqLowShelf) > 0.1 {
            eqNode.bands[1].gain = clampedLs
            lastEqLowShelf = clampedLs
        }
        if abs(clampedPr - lastEqPresence) > 0.1 {
            eqNode.bands[2].gain = clampedPr
            lastEqPresence = clampedPr
        }
        if abs(clampedCut - lastEqCutoff) > 12 {
            eqNode.bands[3].frequency = clampedCut
            lastEqCutoff = clampedCut
        }
    }

    // MARK: - 单次音效（真车回火放炮 / 涡轮泄压 / 起动马达 / 宝马开机和弦）
    func triggerPop(strength: Float, rate: Float) {
        guard !popSamples.isEmpty else { return }
        let idx = Int.random(in: 0..<popSamples.count)
        let samples = popSamples[idx]
        let sr = popSampleRates[idx]
        let adjRate = (sr / engineSampleRate) * Double(max(0.75, min(1.3, rate)))
        let gain = max(0.05, min(0.85, strength))
        enqueueOneShot(samples: samples, rate: adjRate, gain: gain)
    }

    func triggerBlowOff(strength: Float) {
        let dur = 0.36
        let count = Int(engineSampleRate * dur)
        var buf = [Float](repeating: 0, count: count)
        var bpLp: Float = 0
        var bpHp: Float = 0
        var rng: UInt32 = UInt32.random(in: 1...UInt32.max)
        for i in 0..<count {
            let t = Double(i) / engineSampleRate
            rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5
            let w = (Float(rng & 0xFFFF) / 32768.0) - 1.0
            let freq = Float(3600.0 * pow(0.32, t / dur))
            let a = min(0.75, max(0.05, (2.0 * Float.pi * freq) / Float(engineSampleRate)))
            bpLp += a * (w - bpLp)
            bpHp += (a * 0.45) * (bpLp - bpHp)
            let env = Float(min(1.0, t / 0.025) * exp(-t / 0.14))
            buf[i] = (bpLp - bpHp) * env * 1.4
        }
        enqueueOneShot(samples: buf, rate: 1.0, gain: max(0.05, min(0.5, strength)))
    }

    func playStarter(cylinders: Int) {
        let dur = 0.56
        let count = Int(engineSampleRate * dur)
        var buf = [Float](repeating: 0, count: count)
        let cyl = Double(max(2, cylinders))
        var angle = 0.0
        var gearPhase = 0.0
        var lp: Float = 0
        var rng: UInt32 = 0x9E3779B9
        for i in 0..<count {
            let t = Double(i) / engineSampleRate
            let comp = pow(cos((angle * cyl * Double.pi) / 360.0), 4.0)
            let crankRpm = 220.0 - 44.0 * comp
            angle += (crankRpm / 60.0) * 360.0 / engineSampleRate
            gearPhase += (2.0 * Double.pi * (crankRpm * 3.6)) / engineSampleRate
            let env = min(1.0, t / 0.04) * min(1.0, (dur - t) / 0.09)
            let gear = sin(gearPhase) * 0.22 + sin(gearPhase * 2.0) * 0.12
            let thump = sin((angle * cyl * Double.pi) / 180.0) * 0.55 * (0.4 + 0.6 * comp)
            rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5
            let brush = (Double(rng & 0xFFFF) / 32768.0 - 1.0) * 0.1
            let raw = Float(tanh((gear + thump + brush) * 1.45) * env * 0.58)
            lp += 0.22 * (raw - lp)
            buf[i] = lp
        }
        enqueueOneShot(samples: buf, rate: 1.0, gain: 0.72)
    }

    func playEvBootChime() {
        let dur = 1.35
        let count = Int(engineSampleRate * dur)
        var buf = [Float](repeating: 0, count: count)
        let notes: [Double] = [146.83, 220.0, 293.66, 369.99]
        var phases = [Double](repeating: 0, count: notes.count)
        for i in 0..<count {
            let t = Double(i) / engineSampleRate
            var sum: Double = 0
            for n in 0..<notes.count {
                let ramp = min(1.0, t / 0.55)
                let freq = notes[n] * (0.92 + 0.08 * ramp)
                phases[n] += (2.0 * Double.pi * freq) / engineSampleRate
                let attack = 0.25 + Double(n) * 0.06
                let env: Double
                if t < attack {
                    env = t / attack
                } else {
                    env = exp(-(t - attack) / 0.38)
                }
                sum += sin(phases[n]) * env * 0.16
            }
            buf[i] = Float(sum)
        }
        enqueueOneShot(samples: buf, rate: 1.0, gain: 0.78)
    }

    private func enqueueOneShot(samples: [Float], rate: Double, gain: Float) {
        guard !samples.isEmpty else { return }
        stateLock.lock()
        if pendingOneShots.count < 8 {
            pendingOneShots.append((samples: samples, rate: rate, gain: gain))
        }
        stateLock.unlock()
    }

    // MARK: - 从 Bundle 读取 WAV（原生 AVAudioFile，零解码兼容坑）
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
                self.popsLoaded = !loadedSamples.isEmpty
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
            print("NativeRoarEngine: failed to load manifest for \(packId)")
            return nil
        }

        var onLayers: [SampleLayerData] = []
        var offLayers: [SampleLayerData] = []

        for item in manifest.loops {
            let wavURL = baseURL.appendingPathComponent(item.file)
            guard let (pcm, sr) = readMonoFloatWav(url: wavURL), !pcm.isEmpty else {
                continue
            }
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

    // MARK: - 核心实时音频渲染回调（100% Real-Time Safe，零阻塞零分配）
    @inline(__always)
    private func nextRandFloat() -> Float {
        var x = rtRng
        x ^= x << 13
        x ^= x >> 17
        x ^= x << 5
        rtRng = x
        return Float(x) * (1.0 / 4294967296.0)
    }

    private func syncRealtimeStateIfPossible() {
        if !stateLock.tryLock() { return }
        rtParams = sharedParams

        if sharedPackGeneration != rtPackGeneration {
            rtPack = sharedPack
            rtPackGeneration = sharedPackGeneration
            // 错开初始相位防止相邻层梳状干涉
            for i in 0..<16 {
                rtOnPhases[i] = Double((i * 1973) % 4096)
                rtOffPhases[i] = Double((i * 2311) % 4096)
                rtOnGains[i] = 0
                rtOffGains[i] = 0
            }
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
            let sr = Float(engineSampleRate)
            rtPipe1Len = max(16, min(4095, Int(((2.0 * rtCombSpec.pipeLen1) / 480.0) * sr)))
            rtPipe2Len = max(16, min(4095, Int(((2.0 * rtCombSpec.pipeLen2) / 480.0) * sr)))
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

    private func renderAudio(frameCount: Int, audioBufferList: UnsafeMutablePointer<AudioBufferList>) {
        syncRealtimeStateIfPossible()

        let abl = UnsafeMutableAudioBufferListPointer(audioBufferList)
        guard let firstBuf = abl.first, let rawPtr = firstBuf.mData else { return }
        let out = rawPtr.assumingMemoryBound(to: Float.self)

        let p = rtParams
        let targetMaster: Float = p.running ? max(0, min(1.0, p.masterVolume)) : 0
        let targetSpeedBoost: Float = max(1.0, min(2.2, p.speedBoostGain))

        // 预先计算 Sample 模式各层目标增益与播放速率（每渲染块约 5~10ms 算一次，极省 CPU）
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
                    computeLayerTargets(layers: pack.onLayers, count: onCount, rpm: clampedRpm, logR: logR, trackWeight: onMix, outGains: tg, outRates: tr)
                }
            }
            if hasOff {
                withUnsafeMutablePointer(to: &targetOffGains) { tgPtr in
                    let tg = UnsafeMutableRawPointer(tgPtr).assumingMemoryBound(to: Float.self)
                    withUnsafeMutablePointer(to: &targetOffRates) { trPtr in
                        let tr = UnsafeMutableRawPointer(trPtr).assumingMemoryBound(to: Double.self)
                        computeLayerTargets(layers: pack.offLayers, count: offCount, rpm: clampedRpm, logR: logR, trackWeight: offMix, outGains: tg, outRates: tr)
                    }
                }
            }
        }

        let targetSampleOut: Float = (p.mode == .sample && p.running && p.sampleLevel > 0.0005) ? min(0.78, p.sampleLevel) : 0
        let dt = Float(1.0 / engineSampleRate)
        let srDouble = engineSampleRate

        // Combustion 块级预计算
        let combCyl = max(1, min(16, rtCombSpec.cylinders))
        let combRpm = max(0, p.combRpm)
        let combDTheta = (combRpm / 60.0) * 360.0 * dt
        let combBaseTau = max(0.00085, min(rtCombSpec.maxTau, (rtCombSpec.width * 138.0) / (max(combRpm, 280.0) * Float(combCyl))))
        let combWarmAlpha = min(0.65, 0.16 + p.combLoad * 0.24 + min(1.0, combRpm / 7000.0) * 0.22)
        let combCutAlpha = min(0.85, max(0.03, (2.0 * Float.pi * p.combCutoffHz) / Float(srDouble)))
        let combTargetLvl: Float = (p.mode == .combustion && p.running) ? min(1.3, p.combLevel) : 0
        let combTargetSub: Float = (p.mode == .combustion && p.running) ? min(0.6, p.combSubGain) : 0

        // EV-Jet 块级预计算
        let jetCutAlpha = min(0.75, max(0.015, (2.0 * Float.pi * p.jetCutoffHz) / Float(srDouble)))

        withUnsafePointer(to: &targetOnGains) { onGPtr in
            let onGT = UnsafeRawPointer(onGPtr).assumingMemoryBound(to: Float.self)
            withUnsafePointer(to: &targetOffGains) { offGPtr in
                let offGT = UnsafeRawPointer(offGPtr).assumingMemoryBound(to: Float.self)
                withUnsafePointer(to: &targetOnRates) { onRPtr in
                    let onRT = UnsafeRawPointer(onRPtr).assumingMemoryBound(to: Double.self)
                    withUnsafePointer(to: &targetOffRates) { offRPtr in
                        let offRT = UnsafeRawPointer(offRPtr).assumingMemoryBound(to: Double.self)

                        for frame in 0..<frameCount {
                            rtSmoothMasterVol += (targetMaster - rtSmoothMasterVol) * 0.0015
                            rtSmoothSpeedBoost += (targetSpeedBoost - rtSmoothSpeedBoost) * 0.0008

                            var engineSample: Float = 0

                            if let pack = activePack, onCount > 0 {
                                rtSmoothSampleOut += (targetSampleOut - rtSmoothSampleOut) * 0.002
                                if rtSmoothSampleOut > 0.00005 {
                                    var mix: Float = 0
                                    for i in 0..<onCount {
                                        rtOnGains[i] += (onGT[i] - rtOnGains[i]) * 0.0025
                                        rtOnRates[i] += (onRT[i] - rtOnRates[i]) * 0.0025
                                        let g = rtOnGains[i]
                                        if g > 0.0002 {
                                            let layer = pack.onLayers[i]
                                            let s = readInterpolatedSample(layer: layer, phase: &rtOnPhases[i], inc: rtOnRates[i])
                                            mix += s * g
                                        }
                                    }
                                    for i in 0..<offCount {
                                        rtOffGains[i] += (offGT[i] - rtOffGains[i]) * 0.0025
                                        rtOffRates[i] += (offRT[i] - rtOffRates[i]) * 0.0025
                                        let g = rtOffGains[i]
                                        if g > 0.0002 {
                                            let layer = pack.offLayers[i]
                                            let s = readInterpolatedSample(layer: layer, phase: &rtOffPhases[i], inc: rtOffRates[i])
                                            mix += s * g
                                        }
                                    }
                                    engineSample = mix * rtSmoothSampleOut * 1.12
                                }
                            } else if p.mode == .combustion {
                                rtCombSmoothLevel += (combTargetLvl - rtCombSmoothLevel) * 0.002
                                rtCombSmoothSub += (combTargetSub - rtCombSmoothSub) * 0.002
                                if combRpm >= 40 && (rtCombSmoothLevel > 0.0001 || rtCombSmoothSub > 0.0001) {
                                    engineSample = renderCombustionSample(
                                        p: p,
                                        cyl: combCyl,
                                        dTheta: combDTheta,
                                        baseTau: combBaseTau,
                                        warmAlpha: combWarmAlpha,
                                        cutAlpha: combCutAlpha,
                                        dt: dt,
                                        srDouble: srDouble
                                    )
                                }
                            } else if p.mode == .evJet && p.running && p.jetMasterGain > 0.0001 {
                                engineSample = renderEvJetSample(p: p, cutAlpha: jetCutAlpha, srDouble: srDouble)
                            }

                            // 叠加单次音效（真车回火放炮 / 起动马达 / 泄压阀 / 开机和弦）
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

                            // 总线合并 + 随车速补偿 + 母带柔和防破音限幅
                            let combined = (engineSample * rtSmoothSpeedBoost + fxSample * 0.72) * rtSmoothMasterVol * 0.85
                            out[frame] = tanh(combined * 1.15) * 0.92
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

            let pitchRatio = max(0.45, min(2.0, rpm / layer.rpm))
            outRates[i] = (layer.sampleRate / engineSampleRate) * pitchRatio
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
        cutAlpha: Float,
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
        let shaped = tanh(rtWarmLp * 1.25)

        // DC Blocker
        let dcY = shaped - rtDcX1 + 0.995 * rtDcY1
        rtDcX1 = shaped
        rtDcY1 = dcY

        // 动态排气管低通
        rtCombLpState += cutAlpha * (dcY - rtCombLpState)

        // 车载低音炮次谐波
        rtSubPhase1 += (2.0 * Double.pi * Double(p.combSubFreq)) / srDouble
        if rtSubPhase1 > 2.0 * Double.pi { rtSubPhase1 -= 2.0 * Double.pi }
        rtSubPhase2 += (2.0 * Double.pi * Double(p.combSubFreq * 0.5 < 42 ? p.combSubFreq * 1.5 : p.combSubFreq * 0.5)) / srDouble
        if rtSubPhase2 > 2.0 * Double.pi { rtSubPhase2 -= 2.0 * Double.pi }
        let subSig = (Float(sin(rtSubPhase1)) + Float(sin(rtSubPhase2)) * 0.42) * rtCombSmoothSub

        // 涡轮 / 机械增压 / 进气声
        var auxSig: Float = 0
        if p.combTurboGain > 0.001 {
            rtTurboPhase += (2.0 * Double.pi * Double(p.combTurboFreq)) / srDouble
            if rtTurboPhase > 2.0 * Double.pi { rtTurboPhase -= 2.0 * Double.pi }
            auxSig += Float(sin(rtTurboPhase)) * p.combTurboGain
        }
        if p.combScGain > 0.001 {
            rtScPhase += (2.0 * Double.pi * Double(p.combScFreq)) / srDouble
            if rtScPhase > 2.0 * Double.pi { rtScPhase -= 2.0 * Double.pi }
            auxSig += Float(sin(rtScPhase) * 0.7 + sin(rtScPhase * 2.0) * 0.3) * p.combScGain
        }
        if p.combIntakeGain > 0.001 {
            auxSig += (nextRandFloat() * 2.0 - 1.0) * p.combIntakeGain * 0.35
        }

        return rtCombLpState * rtCombSmoothLevel * 0.75 + subSig + auxSig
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

        // 粉红噪声喷气轰鸣
        let white = nextRandFloat() * 2.0 - 1.0
        rtPinkB0 = 0.99765 * rtPinkB0 + white * 0.0990460
        rtPinkB1 = 0.96300 * rtPinkB1 + white * 0.2965164
        rtPinkB2 = 0.57000 * rtPinkB2 + white * 1.0526913
        let pink = (rtPinkB0 + rtPinkB1 + rtPinkB2 + white * 0.1848) * 0.14
        rtJetNoiseLp += 0.045 * (pink - rtJetNoiseLp)
        rtJetAirLp += 0.12 * (pink - rtJetAirLp)
        rtJetAirHp += 0.03 * (rtJetAirLp - rtJetAirHp)
        let airBand = rtJetAirLp - rtJetAirHp

        // 双低音炮次谐波
        rtJetSubPhaseA += (2.0 * Double.pi * Double(p.jetSubFreq)) / srDouble
        if rtJetSubPhaseA > 2.0 * Double.pi { rtJetSubPhaseA -= 2.0 * Double.pi }
        rtJetSubPhaseB += (2.0 * Double.pi * Double(p.jetSubFreq + 0.4)) / srDouble
        if rtJetSubPhaseB > 2.0 * Double.pi { rtJetSubPhaseB -= 2.0 * Double.pi }
        let subSig = (Float(sin(rtJetSubPhaseA)) + Float(sin(rtJetSubPhaseB)) * 0.45) * p.jetSubGain

        let total = rtJetLp2 * p.jetChordGain + rtJetNoiseLp * p.jetNoiseGain * 1.6 + airBand * p.jetAirGain * 1.4 + subSig
        return total * p.jetMasterGain
    }
}
