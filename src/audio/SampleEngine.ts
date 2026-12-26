/**
 * 多转速层真车实录采样引擎 (Multi-Layer Log-RPM Sample Crossfade Engine)
 * 支持给油层 (on) + 收油滑行层 (off) 双轨道实时交叉混音、对数转速等功率平滑过渡。
 */

export interface SampleLoopDef {
  file: string;
  rpm: number;
  layer: 'on' | 'off';
  gain?: number;
}

export interface SampleManifest {
  version: number;
  name: string;
  loops: SampleLoopDef[];
}

interface ActiveLayerNode {
  rpm: number;
  logRpm: number;
  baseGain: number;
  source: AudioBufferSourceNode;
  gainNode: GainNode;
}

interface CachedPack {
  manifest: SampleManifest;
  buffers: Map<string, AudioBuffer>;
}

/**
 * Capacitor iOS 兼容二进制读取器：
 * iOS WKURLSchemeHandler 返回本地 .wav 时常使用无状态码的 URLResponse（fetch 中 res.status === 0, res.ok === false）。
 * 优先 fetch（放行 status === 0），若拿到空字节则自动用 XMLHttpRequest(arraybuffer) 兜底，100% 读取成功。
 */
async function loadBinaryAsset(url: string): Promise<ArrayBuffer> {
  try {
    const res = await fetch(url);
    if (res.ok || res.status === 0) {
      const arr = await res.arrayBuffer();
      if (arr.byteLength > 0) return arr;
    }
  } catch {
    // 回退 XHR
  }

  return await new Promise<ArrayBuffer>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url, true);
    xhr.responseType = 'arraybuffer';
    xhr.onload = () => {
      if ((xhr.status === 200 || xhr.status === 0) && xhr.response instanceof ArrayBuffer && xhr.response.byteLength > 0) {
        resolve(xhr.response);
      } else {
        reject(new Error(`XHR ${xhr.status} on ${url}`));
      }
    };
    xhr.onerror = () => reject(new Error(`XHR network error on ${url}`));
    xhr.send();
  });
}

/**
 * 零依赖纯 JS PCM WAV 解码器：
 * 直接从 ArrayBuffer 解析 16-bit PCM WAV 并构造 AudioBuffer，
 * 彻底绕过 iOS WKWebView AudioContext.decodeAudioData() 偶发拒绝解码的兼容性大坑！
 */
function tryDecodePcmWav(ctx: AudioContext, arr: ArrayBuffer): AudioBuffer | null {
  if (arr.byteLength < 44) return null;
  const view = new DataView(arr);
  const tag = (off: number) =>
    String.fromCharCode(view.getUint8(off), view.getUint8(off + 1), view.getUint8(off + 2), view.getUint8(off + 3));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;

  let off = 12;
  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataLength = 0;

  while (off + 8 <= arr.byteLength) {
    const id = tag(off);
    const size = view.getUint32(off + 4, true);
    if (id === 'fmt ' && off + 8 + 16 <= arr.byteLength) {
      audioFormat = view.getUint16(off + 8, true);
      numChannels = view.getUint16(off + 10, true);
      sampleRate = view.getUint32(off + 12, true);
      bitsPerSample = view.getUint16(off + 22, true);
    } else if (id === 'data') {
      dataOffset = off + 8;
      dataLength = Math.min(size, arr.byteLength - dataOffset);
      break;
    }
    off += 8 + size + (size & 1);
  }

  if (audioFormat !== 1 || bitsPerSample !== 16 || numChannels < 1 || numChannels > 2 || sampleRate < 8000 || dataOffset < 0) {
    return null;
  }

  const bytesPerFrame = numChannels * 2;
  const frameCount = Math.floor(dataLength / bytesPerFrame);
  if (frameCount <= 0) return null;

  const audioBuf = ctx.createBuffer(numChannels, frameCount, sampleRate);
  const channels: Float32Array[] = [];
  for (let ch = 0; ch < numChannels; ch++) {
    channels.push(audioBuf.getChannelData(ch));
  }
  let p = dataOffset;
  for (let i = 0; i < frameCount; i++) {
    for (let ch = 0; ch < numChannels; ch++) {
      channels[ch][i] = view.getInt16(p, true) / 32768;
      p += 2;
    }
  }
  return audioBuf;
}

export class SampleEngine {
  private ctx: AudioContext;
  private outputNode: GainNode;
  private highpassNode: BiquadFilterNode;
  private filterNode: BiquadFilterNode;
  private bodyEQ: BiquadFilterNode;
  private presenceEQ: BiquadFilterNode;

  private cache = new Map<string, CachedPack>();
  private loadingId: string | null = null;
  private activePackId: string | null = null;
  private onLayers: ActiveLayerNode[] = [];
  private offLayers: ActiveLayerNode[] = [];
  private smoothBlend = 0.5; // 平滑 on/off 轨切换，彻底消除降档硬切爆音
  private ready = false;
  private onStatusChange?: (msg: string | null) => void;

  constructor(
    ctx: AudioContext,
    destination: AudioNode,
    onStatusChange?: (msg: string | null) => void
  ) {
    this.ctx = ctx;
    this.onStatusChange = onStatusChange;

    // 78Hz 高通精准切掉宝马密闭车厢与座椅低音炮的“飞机嗡嗡”轰头共振，保留真实紧致排气低频
    this.highpassNode = ctx.createBiquadFilter();
    this.highpassNode.type = 'highpass';
    this.highpassNode.frequency.value = 78;
    this.highpassNode.Q.value = 0.7;

    this.bodyEQ = ctx.createBiquadFilter();
    this.bodyEQ.type = 'lowshelf';
    this.bodyEQ.frequency.value = 135;
    this.bodyEQ.gain.value = 0;

    // 1.65kHz 轻微临场感提亮，还原真实发动机的机械咬合颗粒感与排气金属质感
    this.presenceEQ = ctx.createBiquadFilter();
    this.presenceEQ.type = 'peaking';
    this.presenceEQ.frequency.value = 1650;
    this.presenceEQ.Q.value = 0.85;
    this.presenceEQ.gain.value = 1.8;

    // 放开至 8.8kHz 还原真车清晰高频声浪（仅裁掉刺耳超高频嘶嘶风噪）
    this.filterNode = ctx.createBiquadFilter();
    this.filterNode.type = 'lowpass';
    this.filterNode.frequency.value = 8800;
    this.filterNode.Q.value = 0.65;

    this.outputNode = ctx.createGain();
    this.outputNode.gain.value = 0.0001;

    this.highpassNode.connect(this.bodyEQ);
    this.bodyEQ.connect(this.presenceEQ);
    this.presenceEQ.connect(this.filterNode);
    this.filterNode.connect(this.outputNode);
    this.outputNode.connect(destination);
  }

  public isReadyFor(packId: string | undefined): boolean {
    return Boolean(packId && this.ready && this.activePackId === packId);
  }

  public stopActive(): void {
    this.ready = false;
    this.activePackId = null;
    this.teardownNodes();
    const now = this.ctx.currentTime;
    this.outputNode.gain.setTargetAtTime(0.0001, now, 0.03);
  }

  private teardownNodes(): void {
    const stopList = [...this.onLayers, ...this.offLayers];
    this.onLayers = [];
    this.offLayers = [];
    for (const layer of stopList) {
      try {
        layer.source.stop();
        layer.source.disconnect();
        layer.gainNode.disconnect();
      } catch {
        // 忽略已停止节点
      }
    }
  }

  public async loadPack(packId: string): Promise<boolean> {
    if (this.activePackId === packId && this.ready) return true;
    this.loadingId = packId;
    this.ready = false;
    this.teardownNodes();

    try {
      let cached = this.cache.get(packId);
      if (!cached) {
        this.onStatusChange?.(`正在加载 ${packId.toUpperCase()} 实车原录采样…`);
        // 原生 iOS/Android Capacitor 本地包不附加 query string，彻底避免 WKURLSchemeHandler 路径匹配失败
        const isNative = typeof window !== 'undefined' && window.location.protocol === 'capacitor:';
        const cacheBust = isNative ? '' : '?v=5';
        const manifestRes = await fetch(`/samples/${packId}/manifest.json${cacheBust}`);
        if (!manifestRes.ok && manifestRes.status !== 0) throw new Error(`HTTP ${manifestRes.status}`);
        const manifest = (await manifestRes.json()) as SampleManifest;

        const buffers = new Map<string, AudioBuffer>();
        await Promise.all(
          manifest.loops.map(async (loop) => {
            const arr = await loadBinaryAsset(`/samples/${packId}/${loop.file}${cacheBust}`);
            const pcmBuf = tryDecodePcmWav(this.ctx, arr);
            const audioBuf = pcmBuf ?? (await this.ctx.decodeAudioData(arr));
            buffers.set(loop.file, audioBuf);
          })
        );
        cached = { manifest, buffers };
        this.cache.set(packId, cached);
      }

      // 若加载过程中用户已切换其他车型，放弃激活
      if (this.loadingId !== packId) return false;

      // 纯电 i3 与 195 拖拉机主频偏低，放宽至 38/45Hz 保留厚实低盘；超跑保持 78Hz 切掉轰头共振
      const hpHz = packId === 'i3_iconic' ? 38 : packId === 'tractor_195' ? 45 : 78;
      this.highpassNode.frequency.setTargetAtTime(hpHz, this.ctx.currentTime, 0.03);
      this.mountPackNodes(cached);
      this.activePackId = packId;
      this.ready = true;
      this.onStatusChange?.(null);
      return true;
    } catch (err) {
      if (this.loadingId === packId) {
        this.ready = false;
        const msg = err instanceof Error ? err.message : String(err);
        this.onStatusChange?.(`采样加载失败: ${msg}`);
      }
      return false;
    }
  }

  private mountPackNodes(pack: CachedPack): void {
    this.teardownNodes();
    const now = this.ctx.currentTime;

    const buildTrack = (layerType: 'on' | 'off'): ActiveLayerNode[] => {
      return pack.manifest.loops
        .filter((l) => l.layer === layerType)
        .sort((a, b) => a.rpm - b.rpm)
        .map((l) => {
          const buf = pack.buffers.get(l.file)!;
          const source = this.ctx.createBufferSource();
          source.buffer = buf;
          source.loop = true;

          const gainNode = this.ctx.createGain();
          gainNode.gain.value = 0.0001;

          source.connect(gainNode);
          gainNode.connect(this.highpassNode);
          // 轻微错开起始相位防止相邻转速层完全同相叠加梳状干涉
          source.start(now, Math.random() * Math.min(0.2, buf.duration * 0.4));

          return {
            rpm: l.rpm,
            logRpm: Math.log(Math.max(100, l.rpm)),
            baseGain: l.gain ?? 1.0,
            source,
            gainNode
          };
        });
    };

    this.onLayers = buildTrack('on');
    this.offLayers = buildTrack('off');
  }

  private updateTrack(layers: ActiveLayerNode[], rpm: number, trackWeight: number, now: number): void {
    const count = layers.length;
    if (count === 0) return;

    const clampedRpm = Math.max(300, rpm);
    const logR = Math.log(clampedRpm);

    for (let i = 0; i < count; i++) {
      const layer = layers[i];
      // 计算该采样层的等功率交叉淡入淡出权重
      let w = 0;
      if (count === 1) {
        w = 1;
      } else if (i === 0 && logR <= layer.logRpm) {
        w = 1;
      } else if (i === count - 1 && logR >= layer.logRpm) {
        w = 1;
      } else {
        // 找到相邻上下区间
        if (i < count - 1 && logR >= layer.logRpm && logR <= layers[i + 1].logRpm) {
          const t = (logR - layer.logRpm) / Math.max(0.001, layers[i + 1].logRpm - layer.logRpm);
          w = Math.cos((t * Math.PI) / 2);
        } else if (i > 0 && logR >= layers[i - 1].logRpm && logR <= layer.logRpm) {
          const t = (logR - layers[i - 1].logRpm) / Math.max(0.001, layer.logRpm - layers[i - 1].logRpm);
          w = Math.sin((t * Math.PI) / 2);
        }
      }

      // 动态变调率限幅防止过度失真；放宽下限至 0.36 让超跑低怠速自然沉稳不卡音高
      const rate = Math.max(0.36, Math.min(2.0, clampedRpm / layer.rpm));
      layer.source.playbackRate.setTargetAtTime(rate, now, 0.024);

      const g = Math.max(0.0001, w * trackWeight * layer.baseGain);
      layer.gainNode.gain.setTargetAtTime(g, now, 0.03);
    }
  }

  /**
   * 实时驱动真车采样层
   * @param rpm 当前发动机转速
   * @param load 当前油门负载 0~1
   * @param overrun 是否收油滑行
   * @param masterLevel 叠加驾驶模式阀门 + 巡航收阀后的综合音量
   * @param cutoffHz 随油门/阀门/音色动态变化的低通滤波截止频率
   * @param lowShelfDb 车载低音炮低频增强 dB
   */
  public update(
    rpm: number,
    load: number,
    overrun: boolean,
    masterLevel: number,
    cutoffHz: number,
    lowShelfDb: number
  ): void {
    const now = this.ctx.currentTime;
    if (!this.ready) {
      this.outputNode.gain.setTargetAtTime(0.0001, now, 0.03);
      return;
    }

    const hasOff = this.offLayers.length > 0;
    let onMix = 1.0;
    let offMix = 0.0;

    if (hasOff) {
      if (this.activePackId === 'tractor_195') {
        // 195 单缸柴油机给油与收油彻底分明：给油 100% 硬敲缸 on 轨，松油立刻切到 90% 断油空心噗噗 off 轨！
        const targetBlend = overrun ? 0.14 : 1.0;
        this.smoothBlend += (targetBlend - this.smoothBlend) * 0.25;
      } else {
        // 开源 off_*.wav 含较多风洞/拉平单调嗡鸣（像飞机噪音），因此全程以真实充满气缸脉冲颗粒的 on_*.wav 为主轨：
        // 给油时 96% on 轨，收油滑行时保持 85% on 轨（经暗化滤波还原真实引擎收油颗粒感）+ 仅 15% off 轨做极淡底色，
        // 彻底消灭滑行“飞机降落长鸣”！
        const targetBlend = overrun ? 0.78 : Math.max(0.86, Math.min(0.98, 0.86 + load * 0.12));
        this.smoothBlend += (targetBlend - this.smoothBlend) * 0.28;
      }
      onMix = Math.sin((this.smoothBlend * Math.PI) / 2);
      offMix = Math.cos((this.smoothBlend * Math.PI) / 2);
    }

    this.updateTrack(this.onLayers, rpm, onMix, now);
    if (hasOff) {
      this.updateTrack(this.offLayers, rpm, offMix, now);
    }

    // 收油不燃烧时把 1.65kHz 金属爆发高频压低，凸显真油车收油后沉稳的发动机气缸反拖颗粒感
    this.presenceEQ.gain.setTargetAtTime(overrun ? -2.8 : 1.8, now, 0.045);
    this.bodyEQ.gain.setTargetAtTime(Math.max(-3.0, Math.min(3.5, lowShelfDb)), now, 0.035);
    this.filterNode.frequency.setTargetAtTime(Math.max(420, Math.min(8800, cutoffHz)), now, 0.03);
    // 极低音量时直接真静音归 0（彻底消除 0 码静止残留底噪），放宽上限匹配 6 款超跑 -20dB 原始响度补偿
    const outGain = masterLevel <= 0.0005 ? 0 : Math.min(1.15, masterLevel);
    this.outputNode.gain.setTargetAtTime(outGain, now, outGain === 0 ? 0.02 : 0.025);
  }

  public dispose(): void {
    this.stopActive();
    this.cache.clear();
  }
}
