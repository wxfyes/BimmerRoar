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

export class SampleEngine {
  private ctx: AudioContext;
  private outputNode: GainNode;
  private highpassNode: BiquadFilterNode;
  private filterNode: BiquadFilterNode;
  private bodyEQ: BiquadFilterNode;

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

    // 45Hz 高通滤除实车录音里的车厢次声震动与低频扑麦杂音
    this.highpassNode = ctx.createBiquadFilter();
    this.highpassNode.type = 'highpass';
    this.highpassNode.frequency.value = 45;
    this.highpassNode.Q.value = 0.7;

    this.bodyEQ = ctx.createBiquadFilter();
    this.bodyEQ.type = 'lowshelf';
    this.bodyEQ.frequency.value = 115;
    this.bodyEQ.gain.value = 2.0;

    // 柔和低通滤除实车户外录音 >5.8kHz 的风噪/沙沙底噪
    this.filterNode = ctx.createBiquadFilter();
    this.filterNode.type = 'lowpass';
    this.filterNode.frequency.value = 5400;
    this.filterNode.Q.value = 0.65;

    this.outputNode = ctx.createGain();
    this.outputNode.gain.value = 0.0001;

    this.highpassNode.connect(this.bodyEQ);
    this.bodyEQ.connect(this.filterNode);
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
        const cacheBust = '?v=2';
        const manifestRes = await fetch(`/samples/${packId}/manifest.json${cacheBust}`);
        if (!manifestRes.ok) throw new Error(`HTTP ${manifestRes.status}`);
        const manifest = (await manifestRes.json()) as SampleManifest;

        const buffers = new Map<string, AudioBuffer>();
        await Promise.all(
          manifest.loops.map(async (loop) => {
            const res = await fetch(`/samples/${packId}/${loop.file}${cacheBust}`);
            if (!res.ok) throw new Error(`HTTP ${res.status} on ${loop.file}`);
            const arr = await res.arrayBuffer();
            const audioBuf = await this.ctx.decodeAudioData(arr);
            buffers.set(loop.file, audioBuf);
          })
        );
        cached = { manifest, buffers };
        this.cache.set(packId, cached);
      }

      // 若加载过程中用户已切换其他车型，放弃激活
      if (this.loadingId !== packId) return false;

      this.mountPackNodes(cached);
      this.activePackId = packId;
      this.ready = true;
      this.onStatusChange?.(null);
      return true;
    } catch {
      if (this.loadingId === packId) {
        this.ready = false;
        this.onStatusChange?.(null);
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

      // 动态变调率限幅防止低转/极高转过度失真，平滑时间加柔避免升/降档咔哒爆音
      const rate = Math.max(0.45, Math.min(2.0, clampedRpm / layer.rpm));
      layer.source.playbackRate.setTargetAtTime(rate, now, 0.048);

      const g = Math.max(0.0001, w * trackWeight * layer.baseGain);
      layer.gainNode.gain.setTargetAtTime(g, now, 0.052);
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
      // 给油与收油双轨用一阶平滑过渡，彻底杜绝降档补油瞬间 overrun 翻转导致的硬切爆音
      const targetBlend = overrun ? 0.1 : Math.max(0.2, Math.min(1, 0.25 + load * 0.8));
      this.smoothBlend += (targetBlend - this.smoothBlend) * 0.22;
      onMix = Math.sin((this.smoothBlend * Math.PI) / 2);
      offMix = Math.cos((this.smoothBlend * Math.PI) / 2);
    }

    this.updateTrack(this.onLayers, rpm, onMix, now);
    if (hasOff) {
      this.updateTrack(this.offLayers, rpm, offMix, now);
    }

    this.bodyEQ.gain.setTargetAtTime(Math.max(-2, Math.min(3.5, lowShelfDb)), now, 0.06);
    this.filterNode.frequency.setTargetAtTime(Math.max(520, Math.min(5400, cutoffHz)), now, 0.05);
    this.outputNode.gain.setTargetAtTime(Math.max(0.0001, Math.min(0.72, masterLevel)), now, 0.05);
  }

  public dispose(): void {
    this.stopActive();
    this.cache.clear();
  }
}
