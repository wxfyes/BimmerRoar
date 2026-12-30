import React, { useEffect, useRef } from 'react';
import type { CarPreset, DriveState, GearboxSnapshot, TelemetrySourceType } from '../types/engine';
import {
  AmbientCockpitShell,
  arcPath,
  DialTicks,
  GForceRadar,
  MetallicBezel,
  pt,
  RealNeedle,
  SegmentedLedBar,
  SharedClusterDefs,
  SunburstRays,
  TelemetryRows
} from './gauges/dialMath';

interface Props {
  preset: CarPreset;
  snap: GearboxSnapshot;
  running: boolean;
  sourceType: TelemetrySourceType;
  popFlash: boolean;
  bestZeroTo100: number | null;
  liveZeroTo100: number | null;
  zeroTo100Armed: boolean;
}

const DRIVE_STATE_LABEL: Record<DriveState, string> = {
  idle: '原地怠速',
  reverse: 'R 档倒车',
  launch: '起步爆发',
  accelerate: '持续加速',
  cruise: '匀速巡航',
  coast: '收油滑行',
  brake: '刹车降挡',
  corner: '弯道稳态',
  signal_lost: 'GPS 弱信号'
};

const BMW_SPEED_MARKS = [0, 20, 40, 60, 80, 100, 120, 150, 180, 210, 240, 270, 300, 330];

function bmwSpeedAngle(kmh: number): number {
  const clamped = Math.max(0, Math.min(330, kmh));
  let seg = 0;
  while (seg < BMW_SPEED_MARKS.length - 2 && clamped > BMW_SPEED_MARKS[seg + 1]) seg++;
  const frac = (clamped - BMW_SPEED_MARKS[seg]) / (BMW_SPEED_MARKS[seg + 1] - BMW_SPEED_MARKS[seg]);
  return -132 + ((seg + frac) / (BMW_SPEED_MARKS.length - 1)) * 264;
}

/** 中置超大流光放射主表（对标百万超跑 AMG GT / 保时捷 / 法拉利 / 地狱猫原厂 OLED 视觉核心） */
const CenterHeroTachGauge: React.FC<{
  accent: string;
  brandMark: string;
  modeText: string;
  sourceLabel: string;
  rpm: number;
  maxScaleRpm: number;
  redlineRpm: number;
  speed: number;
  gear: number;
  load: number;
  brakePct: number;
  longG: number;
  running: boolean;
  extraLabel: string;
  extraValText: string;
  extraRatio: number;
  faceFill?: string;
  carbon?: boolean;
  showF1Lights?: boolean;
  needleColor?: string;
}> = ({
  accent,
  brandMark,
  modeText,
  sourceLabel,
  rpm,
  maxScaleRpm,
  redlineRpm,
  speed,
  gear,
  load,
  brakePct,
  longG,
  running,
  extraLabel,
  extraValText,
  extraRatio,
  faceFill = 'url(#deepBarrel)',
  carbon = false,
  showF1Lights = false,
  needleColor = '#ff3b30'
}) => {
  const rpmMaxK = Math.max(7, Math.ceil(maxScaleRpm / 1000));
  const labels = Array.from({ length: rpmMaxK + 1 }, (_, i) => i);
  const startDeg = -118;
  const sweepDeg = 236;
  const rpmRatio = Math.max(0, Math.min(1, (running ? rpm : 0) / (rpmMaxK * 1000)));
  const needleDeg = startDeg + rpmRatio * sweepDeg;
  const redFrom = Math.max(1, Math.floor((redlineRpm * 0.87) / 1000));
  const redStartDeg = startDeg + ((redlineRpm * 0.87) / (rpmMaxK * 1000)) * sweepDeg;

  const cx = 600;
  const cy = 228;
  const r = 192;

  return (
    <div className="gauge-stage">
      <svg viewBox="0 0 1200 440" className="gauge-svg" role="img" aria-label={`${brandMark} 全液晶流光仪表盘`}>
        <SharedClusterDefs accent={accent} />
        <AmbientCockpitShell accent={accent} brandMark={brandMark} modeText={modeText} running={running} gear={gear} />

        {/* 左侧赛用斜体遥测区 */}
        <TelemetryRows
          x={58}
          y={110}
          width={280}
          title={sourceLabel}
          accent={accent}
          rows={[
            ['AUDIO', running ? 'RUN' : 'STBY'],
            ['GEAR', running ? `M${gear}` : 'P'],
            ['G-FORCE', `${longG >= 0 ? '+' : ''}${longG.toFixed(2)} G`]
          ]}
        />

        {/* 右侧精密分段 LED 遥测进度条 */}
        <SegmentedLedBar
          x={860}
          y={114}
          width={282}
          label="SIM LOAD"
          valueText={`${Math.round(load * 100)}%`}
          ratio={load}
          accent={accent}
        />
        <SegmentedLedBar
          x={860}
          y={184}
          width={282}
          label="BRAKE"
          valueText={`${brakePct}%`}
          ratio={brakePct / 100}
          accent="#ff2a3c"
          dangerFrom={0.6}
        />
        <SegmentedLedBar
          x={860}
          y={254}
          width={282}
          label={extraLabel}
          valueText={extraValText}
          ratio={extraRatio}
          accent={accent}
        />

        {/* 可选顶部 F1/超跑 14 颗分段换挡 LED 灯带 */}
        {showF1Lights && (
          <g>
            {Array.from({ length: 14 }, (_, i) => {
              const x = 448 + i * 22;
              const lit = running && rpmRatio >= 0.56 + i * 0.028;
              const col = i < 5 ? '#22c55e' : i < 10 ? '#facc15' : '#ff2244';
              return (
                <rect
                  key={i}
                  x={x}
                  y="12"
                  width="15"
                  height="7"
                  rx="2.5"
                  fill={lit ? col : 'rgba(255,255,255,0.12)'}
                  stroke={lit ? col : 'none'}
                  strokeWidth={lit ? '1.5' : undefined}
                  strokeOpacity={lit ? '0.45' : undefined}
                />
              );
            })}
          </g>
        )}

        {/* 中置超大流光放射主表（直径 384px 撑满主视野！） */}
        <MetallicBezel cx={cx} cy={cy} r={r} faceFill={faceFill} carbon={carbon} glowColor={accent} sunburst />
        {/* 进度光晕跟随弧 */}
        {running && rpmRatio > 0.01 && (
          <path
            d={arcPath(cx, cy, r - 3, startDeg, needleDeg)}
            fill="none"
            stroke={rpmRatio > 0.86 ? '#ff2a3c' : accent}
            strokeWidth="5"
            opacity="0.72"
          />
        )}
        {/* 红区高能弧 */}
        <path
          d={arcPath(cx, cy, r - 11, redStartDeg, startDeg + sweepDeg)}
          fill="none"
          stroke="#ff2a3c"
          strokeWidth="12"
          opacity="0.88"
        />
        <DialTicks
          cx={cx}
          cy={cy}
          r={r - 2}
          startDeg={startDeg}
          sweepDeg={sweepDeg}
          labels={labels}
          subdivisions={5}
          redFromIndex={redFrom}
          fontSize={25}
          labelOffset={46}
          italic
        />

        {/* 刀锋主指针（穿过表盘外环指向当前转速） */}
        <RealNeedle cx={cx} cy={cy} length={r - 12} tail={0} angleDeg={needleDeg} color={needleColor} lit={running} hideHub />

        {/* 中央底座反光金属梯形台（100% 复刻 AMG GT / 超跑数字仪表底座质感） */}
        <path
          d={`M ${cx - 116} 364 L ${cx - 56} 214 L ${cx + 56} 214 L ${cx + 116} 364 Z`}
          fill="url(#pedestalMetal)"
        />
        <path
          d={`M ${cx - 116} 364 L ${cx - 56} 214 L ${cx + 56} 214 L ${cx + 116} 364`}
          fill="none"
          stroke="rgba(255,255,255,0.34)"
          strokeWidth="1.5"
        />
        <circle cx={cx} cy={cy} r="96" fill="rgba(4,7,13,0.58)" />
        <text x={cx} y="232" textAnchor="middle" fill="#cbd5e1" fontSize="18" fontWeight="700" fontStyle="italic">
          km/h
        </text>
        <text
          x={cx}
          y="314"
          textAnchor="middle"
          fill="#ffffff"
          fontSize="88"
          fontWeight="900"
          fontStyle="italic"
          letterSpacing="-2"
        >
          {speed}
        </text>
        <text x={cx} y="348" textAnchor="middle" fill="#0f172a" fontSize="17" fontWeight="900" fontStyle="italic">
          {running ? `${Math.round(rpm)} rpm` : 'STANDBY'}
        </text>
      </svg>
    </div>
  );
};

/** 195 单缸柴油拖拉机全景机械飞轮仪表（带暖琥珀工业流光边框 + 真实旋转铸铁大飞轮） */
const TractorFullGauge: React.FC<{
  rpm: number;
  load: number;
  speed: number;
  gear: number;
  running: boolean;
  redline: number;
}> = ({ rpm, load, speed, gear, running, redline }) => {
  const wheelRef = useRef<SVGGElement | null>(null);
  const pulleyRef = useRef<SVGGElement | null>(null);
  const angleRef = useRef(0);
  const rpmRef = useRef(rpm);
  const runningRef = useRef(running);
  rpmRef.current = rpm;
  runningRef.current = running;

  useEffect(() => {
    let rafId = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
      last = now;
      if (runningRef.current && rpmRef.current > 30) {
        const degPerSec = (rpmRef.current / 60) * 195;
        angleRef.current = (angleRef.current + degPerSec * dt) % 360;
        if (wheelRef.current) {
          wheelRef.current.setAttribute('transform', `rotate(${angleRef.current.toFixed(1)} 955 240)`);
        }
        if (pulleyRef.current) {
          pulleyRef.current.setAttribute('transform', `rotate(${(angleRef.current * 2.1).toFixed(1)} 742 286)`);
        }
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const maxRpm = Math.max(2400, redline);
  const rpmRatio = Math.max(0, Math.min(1, (running ? rpm : 0) / maxRpm));
  const needleDeg = -132 + rpmRatio * 264;
  const smokeOpacity = running ? Math.min(0.95, 0.22 + load * 0.75) : 0;
  const shakeClass = running && rpm > 100 ? (load > 0.45 ? 'tractor-shake-hard' : 'tractor-shake-idle') : '';

  return (
    <div className={`gauge-stage ${shakeClass}`}>
      <svg viewBox="0 0 1200 440" className="gauge-svg" role="img" aria-label="东方红195单缸柴油拖拉机全景仪表">
        <SharedClusterDefs accent="#f59e0b" />
        <defs>
          <radialGradient id="castIronWheel" cx="38%" cy="35%" r="65%">
            <stop offset="0%" stopColor="#6b7280" />
            <stop offset="60%" stopColor="#2e343d" />
            <stop offset="100%" stopColor="#14171c" />
          </radialGradient>
          <linearGradient id="tractorRedHood" x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#dc2626" />
            <stop offset="55%" stopColor="#991b1b" />
            <stop offset="100%" stopColor="#450a0a" />
          </linearGradient>
        </defs>

        <AmbientCockpitShell
          accent="#f59e0b"
          brandMark="东方红 · S195"
          modeText="DIESEL 1-CYL"
          running={running}
          gear={gear}
          showCenterNotch={false}
        />

        {/* 左侧：复古黄铜圈老式机械指针转速表 (0~2400 RPM) */}
        <MetallicBezel cx={230} cy={222} r={164} ringFill="url(#goldRing)" faceFill="url(#porscheYellowFace)" glowColor="#d97706" />
        <path d={arcPath(230, 222, 148, 82, 132)} fill="none" stroke="#dc2626" strokeWidth="12" opacity="0.85" />
        <DialTicks
          cx={230}
          cy={222}
          r={158}
          startDeg={-132}
          sweepDeg={264}
          labels={['0', '400', '800', '1200', '1600', '2000', '2400']}
          subdivisions={4}
          redFromIndex={5}
          numberColor="#f5e6c8"
          fontSize={18}
          labelOffset={44}
          italic={false}
        />
        <text x="230" y="154" textAnchor="middle" fill="#c7ab7c" fontSize="14" fontWeight="800" letterSpacing="2">
          S195 DIESEL RPM
        </text>
        <rect x="164" y="272" width="132" height="44" rx="8" fill="#090806" stroke="#856436" strokeWidth="1.5" />
        <text x="230" y="302" textAnchor="middle" fill="#fbbf24" fontSize="24" fontWeight="900">
          {running ? Math.round(rpm) : 0}
        </text>
        <RealNeedle cx={230} cy={222} length={130} tail={28} angleDeg={needleDeg} color="#f97316" lit={running} />

        {/* 中央：东方红 S195 复古金属铭牌 + 时速 / 挡位 / 油压水温 */}
        <rect x="442" y="42" width="236" height="56" rx="10" fill="url(#tractorRedHood)" stroke="#f59e0b" strokeWidth="2" />
        <text x="560" y="77" textAnchor="middle" fill="#fef3c7" fontSize="24" fontWeight="900" letterSpacing="4">
          东方红 · S195
        </text>

        <rect x="442" y="114" width="236" height="164" rx="16" fill="#0b0a08" stroke="rgba(217,119,6,0.42)" strokeWidth="1.8" />
        <text x="560" y="144" textAnchor="middle" fill="#a8906a" fontSize="13" fontWeight="700" letterSpacing="2">
          手扶拖拉机时速
        </text>
        <text x="560" y="216" textAnchor="middle" fill="#ffffff" fontSize="72" fontWeight="900" fontStyle="italic">
          {running ? Math.round(speed) : 0}
        </text>
        <text x="560" y="244" textAnchor="middle" fill="#f59e0b" fontSize="15" fontWeight="800">
          KM/H · {running ? `机械 ${gear} 挡` : '空挡待摇'}
        </text>
        <text x="560" y="268" textAnchor="middle" fill="#9ca3af" fontSize="11" fontWeight="600">
          单缸四冲程 · 真机实录声浪
        </text>

        <rect x="442" y="294" width="112" height="86" rx="12" fill="#0d0b09" stroke="#5c472c" strokeWidth="1.5" />
        <text x="498" y="318" textAnchor="middle" fill="#a8906a" fontSize="11" fontWeight="700">机油压力</text>
        <text x="498" y="350" textAnchor="middle" fill="#fbbf24" fontSize="22" fontWeight="800">
          {running ? (0.28 + rpmRatio * 0.24).toFixed(2) : '0.00'}
        </text>
        <text x="498" y="370" textAnchor="middle" fill="#78716c" fontSize="10">MPa</text>

        <rect x="566" y="294" width="112" height="86" rx="12" fill="#0d0b09" stroke="#5c472c" strokeWidth="1.5" />
        <text x="622" y="318" textAnchor="middle" fill="#a8906a" fontSize="11" fontWeight="700">水箱水温</text>
        <text x="622" y="350" textAnchor="middle" fill="#34d399" fontSize="22" fontWeight="800">
          {running ? Math.round(78 + load * 16) : 26}°
        </text>
        <text x="622" y="370" textAnchor="middle" fill="#78716c" fontSize="10">水冷蒸发式</text>

        {/* 右侧：排气管冒黑烟 + 皮带轮 + 超大外露旋转铸铁大飞轮 */}
        <rect x="1084" y="68" width="32" height="90" rx="4" fill="#374151" stroke="#6b7280" strokeWidth="2.5" />
        <rect x="1076" y="60" width="48" height="12" rx="3" fill="#4b5563" stroke="#9ca3af" strokeWidth="1.5" />
        {running && (
          <g style={{ opacity: smokeOpacity }}>
            <circle cx="1100" cy="50" r={10 + load * 11} fill="#52525b" className="smoke-puff puff-1" />
            <circle cx="1116" cy="34" r={12 + load * 14} fill="#3f3f46" className="smoke-puff puff-2" />
            <circle cx="1088" cy="22" r={14 + load * 13} fill="#27272a" className="smoke-puff puff-3" />
          </g>
        )}

        <line x1="742" y1="246" x2="955" y2="106" stroke="#1f242c" strokeWidth="11" strokeLinecap="round" />
        <line x1="742" y1="326" x2="955" y2="374" stroke="#1f242c" strokeWidth="11" strokeLinecap="round" />

        <g ref={pulleyRef}>
          <circle cx="742" cy="286" r="42" fill="#272c34" stroke="#6b7280" strokeWidth="5" />
          <line x1="704" y1="286" x2="780" y2="286" stroke="#4b5563" strokeWidth="5" />
          <line x1="742" y1="248" x2="742" y2="324" stroke="#4b5563" strokeWidth="5" />
          <circle cx="742" cy="286" r="11" fill="#d97706" />
        </g>

        <circle cx="955" cy="240" r="142" fill="none" stroke="rgba(217,119,6,0.22)" strokeWidth="8" strokeDasharray="14 10" />
        <g ref={wheelRef}>
          <circle cx="955" cy="240" r="132" fill="url(#castIronWheel)" stroke="#9ca3af" strokeWidth="10" />
          <circle cx="955" cy="240" r="104" fill="#14171d" stroke="#4b5563" strokeWidth="4" />
          {[0, 60, 120, 180, 240, 300].map((deg) => {
            const p = pt(955, 240, 106, deg);
            return <line key={deg} x1="955" y1="240" x2={p.x} y2={p.y} stroke="#64748b" strokeWidth="15" strokeLinecap="round" />;
          })}
          <circle cx="955" cy="122" r="9" fill="#f59e0b" stroke="#111827" strokeWidth="2" />
          <circle cx="955" cy="240" r="32" fill="#374151" stroke="#cbd5e1" strokeWidth="4" />
          <circle cx="955" cy="240" r="12" fill="#d97706" />
        </g>
      </svg>
    </div>
  );
};

export const MClusterGauge: React.FC<Props> = ({
  preset,
  snap,
  running,
  sourceType,
  popFlash,
  bestZeroTo100,
  liveZeroTo100,
  zeroTo100Armed
}) => {
  const maxScaleRpm = Math.ceil(preset.redlineRpm / 1000) * 1000;
  const displayRpm = running ? snap.rpm : 0;
  const rpmRatio = Math.max(0, Math.min(1, displayRpm / Math.max(1000, maxScaleRpm)));

  const isAtRest = !running || (snap.speedKmh < 1.5 && snap.load < 0.08);
  const rawG = running ? snap.accelMs2 / 9.81 : 0;
  const displayG = isAtRest || Math.abs(rawG) < 0.04 ? 0 : rawG;
  const displayLoad = !running ? 0 : isAtRest && snap.load < 0.06 ? 0 : snap.load;
  const displaySpeed = running ? Math.round(snap.speedKmh) : 0;
  const brakePct = running && snap.driveState === 'brake' ? Math.min(100, Math.round(Math.abs(snap.accelMs2) * 12)) : 0;

  const throttleLabel =
    sourceType === 'gps' ? '虚拟油门' : sourceType === 'obd' ? 'OBD 踏板' : '模拟油门';
  const sourceLabel =
    sourceType === 'gps' ? 'GPS TELEMETRY' : sourceType === 'obd' ? 'OBD-II LIVE' : 'PEDAL DEMO';

  const stateHint = !running
    ? '待机中 · 点击点火'
    : snap.shifting === 'up'
      ? preset.id === 'tractor-195'
        ? '铁齿挂挡咔哒'
        : '升挡断油'
      : snap.shifting === 'down'
        ? '降挡补油'
        : snap.driveState
          ? DRIVE_STATE_LABEL[snap.driveState]
          : snap.overrun
            ? '收油滑行'
            : '×1000 r/min';

  const theme = preset.gaugeTheme || 'bmw-m';

  const renderHeaderBadge = () => {
    if (theme === 'bmw-m' || theme === 'bmw-i3') {
      return (
        <div className="m-stripes" aria-hidden="true">
          <span className="s1" />
          <span className="s2" />
          <span className="s3" />
        </div>
      );
    }
    const labelMap: Record<string, string> = {
      porsche: 'PORSCHE',
      supercar: 'CORSA',
      'gtr-nismo': 'NISMO',
      'hellcat-amg': preset.id === 'amg-gt' ? 'AMG' : 'SRT / R',
      'jet-hud': 'AVIONICS',
      'tractor-195': 'S195'
    };
    return <span className={`theme-chip theme-${theme}`}>{labelMap[theme] ?? 'SPORT'}</span>;
  };

  const renderDial = () => {
    // 1. 东方红 S195 拖拉机全景大飞轮仪表
    if (theme === 'tractor-195') {
      return (
        <TractorFullGauge
          rpm={displayRpm}
          load={displayLoad}
          speed={displaySpeed}
          gear={snap.gear}
          running={running}
          redline={preset.redlineRpm}
        />
      );
    }

    // 2. BMW i3 原厂 OS8 冰蓝流光曲面双翼仪表
    if (theme === 'bmw-i3') {
      const spdFrac = Math.min(1, displaySpeed / 220);
      const pwrPct = running ? (snap.overrun ? -Math.min(45, Math.round(displaySpeed * 0.4)) : Math.round(displayLoad * 100)) : 0;
      const pwrFrac = Math.max(0, Math.min(1, pwrPct / 100));
      const regenFrac = Math.max(0, Math.min(1, -pwrPct / 50));
      return (
        <div className="gauge-stage">
          <svg viewBox="0 0 1200 440" className="gauge-svg" role="img" aria-label="宝马i3 OS8悬浮曲面纯电仪表">
            <SharedClusterDefs accent="#00c2ff" />
            <defs>
              <linearGradient id="os8Power" x1="0%" y1="100%" x2="100%" y2="0%">
                <stop offset="0%" stopColor="#38bdf8" />
                <stop offset="65%" stopColor="#6366f1" />
                <stop offset="100%" stopColor="#ec4899" />
              </linearGradient>
            </defs>
            <AmbientCockpitShell
              accent="#00c2ff"
              brandMark="BMW i · OS8"
              modeText="eDRIVE"
              running={running}
              gear={snap.gear}
            />

            {/* 左侧折角光翼：车速 */}
            <path d="M 68 350 L 200 72 L 298 72 L 176 350 Z" fill="rgba(14,165,233,0.08)" stroke="rgba(56,189,248,0.35)" strokeWidth="2" />
            {Array.from({ length: 18 }, (_, i) => {
              const ratio = i / 17;
              const y = 338 - ratio * 248;
              const xL = 84 + ratio * 124;
              const lit = running && ratio <= spdFrac;
              return (
                <line
                  key={i}
                  x1={xL}
                  y1={y}
                  x2={xL + (i % 3 === 0 ? 50 : 28)}
                  y2={y}
                  stroke={lit ? '#00c2ff' : 'rgba(148,163,184,0.22)'}
                  strokeWidth={i % 3 === 0 ? 5 : 3}
                  strokeLinecap="round"
                  opacity={lit ? 0.96 : 1}
                />
              );
            })}
            {[0, 60, 120, 180, 220].map((v, i) => {
              const ratio = i / 4;
              return (
                <text key={v} x={236 + ratio * 78} y={340 - ratio * 240} fill="#cbd5e1" fontSize="17" fontWeight="800" fontStyle="italic">
                  {v}
                </text>
              );
            })}

            {/* 中央纯电超大数字 + 声波能量律动 */}
            <text x="600" y="96" textAnchor="middle" fill="#38bdf8" fontSize="15" fontWeight="800" letterSpacing="4">
              BMW ICONICSOUNDS ELECTRIC
            </text>
            <text x="600" y="232" textAnchor="middle" fill="#ffffff" fontSize="116" fontWeight="900" fontStyle="italic" letterSpacing="-3">
              {displaySpeed}
            </text>
            <text x="600" y="268" textAnchor="middle" fill="#7dd3fc" fontSize="18" fontWeight="700" letterSpacing="2">
              KM/H · {running ? (snap.overrun ? 'B 动能回收' : 'D 电驱直出') : 'READY'}
            </text>
            <g transform="translate(462 296)">
              {Array.from({ length: 23 }, (_, i) => {
                const dist = Math.abs(i - 11) / 11;
                const h = running ? Math.max(4, Math.round((1 - dist * 0.72) * (10 + displayLoad * 44))) : 4;
                return (
                  <rect
                    key={i}
                    x={i * 12}
                    y={26 - h / 2}
                    width="6"
                    height={h}
                    rx="3"
                    fill={snap.overrun ? '#22d3ee' : '#38bdf8'}
                    opacity={running ? 0.92 : 0.25}
                  />
                );
              })}
            </g>

            {/* 右侧折角光翼：POWER / CHARGE */}
            <path d="M 1132 350 L 1000 72 L 902 72 L 1024 350 Z" fill="rgba(99,102,241,0.08)" stroke="rgba(129,140,248,0.35)" strokeWidth="2" />
            {Array.from({ length: 18 }, (_, i) => {
              const ratio = i / 17;
              const y = 338 - ratio * 248;
              const xR = 1116 - ratio * 124;
              const isChargeZone = i < 4;
              const lit = running && (isChargeZone ? regenFrac >= (3 - i) / 4 : (i - 4) / 13 <= pwrFrac);
              return (
                <line
                  key={i}
                  x1={xR}
                  y1={y}
                  x2={xR - (i % 3 === 0 ? 50 : 28)}
                  y2={y}
                  stroke={lit ? (isChargeZone ? '#2ce8a2' : 'url(#os8Power)') : 'rgba(148,163,184,0.22)'}
                  strokeWidth={i % 3 === 0 ? 5 : 3}
                  strokeLinecap="round"
                />
              );
            })}
            <text x="955" y="124" textAnchor="end" fill="#e2e8f0" fontSize="21" fontWeight="900" fontStyle="italic">100%</text>
            <text x="910" y="246" textAnchor="end" fill="#94a3b8" fontSize="15" fontWeight="800" fontStyle="italic">POWER</text>
            <text x="875" y="330" textAnchor="end" fill="#2ce8a2" fontSize="14" fontWeight="800" fontStyle="italic">CHARGE</text>
          </svg>
        </div>
      );
    }

    // 3. BMW M 冰蓝三色流光 OLED 双放射炮筒 + 中央 M TFT 悬浮屏
    if (theme === 'bmw-m') {
      const rpmMaxK = Math.max(7, Math.ceil(preset.redlineRpm / 1000));
      const rpmLabels = Array.from({ length: rpmMaxK + 1 }, (_, i) => i);
      const rpmDeg = -132 + Math.min(1, displayRpm / (rpmMaxK * 1000)) * 264;
      const spdDeg = bmwSpeedAngle(displaySpeed);
      const redStartDeg = -132 + ((preset.redlineRpm * 0.88) / (rpmMaxK * 1000)) * 264;
      const mBrand = preset.id.startsWith('audi') ? 'AUDI SPORT' : preset.id.startsWith('benz') ? '/////AMG' : '///M POWER';
      const mAccent = preset.id.startsWith('audi') ? '#f97316' : preset.id.startsWith('benz') ? '#10b981' : '#00a8ff';

      return (
        <div className="gauge-stage">
          <svg viewBox="0 0 1200 440" className="gauge-svg" role="img" aria-label="宝马M流光全液晶双炮筒仪表盘">
            <SharedClusterDefs accent={mAccent} />
            <AmbientCockpitShell accent={mAccent} brandMark={mBrand} modeText="M TRACK" running={running} gear={snap.gear} />

            {/* 左大放射流光炮筒：原厂非线性速度表 (0~330 km/h) */}
            <MetallicBezel cx={246} cy={210} r={168} glowColor={mAccent} sunburst />
            <DialTicks
              cx={246}
              cy={210}
              r={162}
              startDeg={-132}
              sweepDeg={264}
              labels={BMW_SPEED_MARKS}
              subdivisions={2}
              numberColor="#f1f5f9"
              fontSize={17}
              labelOffset={38}
              italic
            />
            <text x="246" y="142" textAnchor="middle" fill="#64748b" fontSize="13" fontWeight="800" letterSpacing="2">
              KM/H
            </text>
            <path d={arcPath(246, 210, 96, 140, 220)} fill="none" stroke="rgba(255,255,255,0.08)" strokeWidth="7" strokeLinecap="round" />
            <path
              d={arcPath(246, 210, 96, 220 - Math.max(1, displayLoad * 80), 220)}
              fill="none"
              stroke={mAccent}
              strokeWidth="7"
              strokeLinecap="round"
            />
            <text x="246" y="328" textAnchor="middle" fill="#7dd3fc" fontSize="13" fontWeight="800">
              GAS {Math.round(displayLoad * 100)}%
            </text>
            <RealNeedle cx={246} cy={210} length={136} tail={28} angleDeg={spdDeg} color="#ff3b30" lit={running} />

            {/* 中央悬浮 M 液晶屏 */}
            <rect x="466" y="54" width="268" height="304" rx="18" fill="rgba(5,9,17,0.86)" stroke="rgba(0,168,255,0.34)" strokeWidth="1.6" />
            <rect x="546" y="68" width="34" height="6" rx="2" fill="#00a8ff" />
            <rect x="583" y="68" width="34" height="6" rx="2" fill="#2c5aff" />
            <rect x="620" y="68" width="34" height="6" rx="2" fill="#ff2244" />

            <text x="600" y="148" textAnchor="middle" fill="#ffffff" fontSize="74" fontWeight="900" fontStyle="italic">
              {!running ? 'P' : `M${snap.gear}`}
            </text>
            <text x="600" y="182" textAnchor="middle" fill="#66d1ff" fontSize="24" fontWeight="800" fontStyle="italic">
              {displaySpeed} <tspan fontSize="14" fill="#8b97ad">km/h</tspan>
            </text>
            <text x="600" y="208" textAnchor="middle" fill="#cbd5e1" fontSize="16" fontWeight="700">
              {Math.round(displayRpm)} RPM
            </text>
            <GForceRadar cx={600} cy={284} r={48} longG={displayG} accent={mAccent} />
            <text x="600" y="348" textAnchor="middle" fill="#94a3b8" fontSize="12" fontWeight="700">
              {displayG >= 0 ? '+' : ''}
              {displayG.toFixed(2)} G · {stateHint}
            </text>

            {/* 右大放射流光炮筒：M 转速表 + 顶部 9 颗 M 变色换挡光条 */}
            <MetallicBezel cx={954} cy={210} r={168} glowColor={mAccent} sunburst />
            {Array.from({ length: 9 }, (_, i) => {
              const deg = (i - 4) * 7.8;
              const p1 = pt(954, 210, 184, deg - 2.3);
              const p2 = pt(954, 210, 184, deg + 2.3);
              const lit = running && rpmRatio >= 0.64 + i * 0.036;
              const col = i < 4 ? '#facc15' : i < 7 ? '#fb923c' : '#ff2244';
              return (
                <line
                  key={i}
                  x1={p1.x}
                  y1={p1.y}
                  x2={p2.x}
                  y2={p2.y}
                  stroke={lit ? col : 'rgba(255,255,255,0.14)'}
                  strokeWidth="6.5"
                  strokeLinecap="round"
                />
              );
            })}
            <path d={arcPath(954, 210, 154, redStartDeg, 132)} fill="none" stroke="#ff2244" strokeWidth="10" opacity="0.9" />
            <DialTicks
              cx={954}
              cy={210}
              r={162}
              startDeg={-132}
              sweepDeg={264}
              labels={rpmLabels}
              subdivisions={4}
              redFromIndex={Math.floor((preset.redlineRpm * 0.88) / 1000)}
              numberColor="#f1f5f9"
              fontSize={21}
              labelOffset={40}
              italic
            />
            <text x="954" y="142" textAnchor="middle" fill="#64748b" fontSize="13" fontWeight="800" letterSpacing="2">
              1/min ×1000
            </text>
            <RealNeedle cx={954} cy={210} length={136} tail={28} angleDeg={rpmDeg} color="#ff3b30" lit={running} />
          </svg>
        </div>
      );
    }

    // 4. 保时捷赛道黄流光全液晶座舱
    if (theme === 'porsche') {
      return (
        <CenterHeroTachGauge
          accent="#eab308"
          brandMark="PORSCHE"
          modeText="SPORT PLUS"
          sourceLabel={sourceLabel}
          rpm={displayRpm}
          maxScaleRpm={maxScaleRpm}
          redlineRpm={preset.redlineRpm}
          speed={displaySpeed}
          gear={snap.gear}
          load={displayLoad}
          brakePct={brakePct}
          longG={displayG}
          running={running}
          extraLabel="RPM"
          extraValText={`${Math.round(displayRpm)}`}
          extraRatio={rpmRatio}
          faceFill="url(#porscheYellowFace)"
          needleColor="#facc15"
        />
      );
    }

    // 5. 顶级超跑（法拉利 / 兰博基尼 / 迈凯伦）烈焰流光 + 顶部 14 颗 F1 换挡灯矩阵
    if (theme === 'supercar') {
      const superBrand = preset.id.startsWith('lambo')
        ? 'LAMBORGHINI'
        : preset.id.startsWith('ferrari')
          ? 'FERRARI · 458'
          : 'McLAREN · 765LT';
      const superAccent = preset.id.startsWith('lambo') ? '#f59e0b' : preset.id.startsWith('ferrari') ? '#ef4444' : '#ff6b35';
      return (
        <CenterHeroTachGauge
          accent={superAccent}
          brandMark={superBrand}
          modeText="CORSA"
          sourceLabel={sourceLabel}
          rpm={displayRpm}
          maxScaleRpm={maxScaleRpm}
          redlineRpm={preset.redlineRpm}
          speed={displaySpeed}
          gear={snap.gear}
          load={displayLoad}
          brakePct={brakePct}
          longG={displayG}
          running={running}
          extraLabel="RPM"
          extraValText={`${Math.round(displayRpm)}`}
          extraRatio={rpmRatio}
          carbon
          showF1Lights
          needleColor="#ff2a3c"
        />
      );
    }

    // 6. GT-R NISMO 碳纤维赤红流光座舱 + 双涡轮 BOOST 压力条
    if (theme === 'gtr-nismo') {
      const boostBar = running ? Math.max(0, displayLoad * rpmRatio * 1.45) : 0;
      return (
        <CenterHeroTachGauge
          accent="#fb7185"
          brandMark="GT-R · NISMO"
          modeText="R-MODE"
          sourceLabel={sourceLabel}
          rpm={displayRpm}
          maxScaleRpm={maxScaleRpm}
          redlineRpm={preset.redlineRpm}
          speed={displaySpeed}
          gear={snap.gear}
          load={displayLoad}
          brakePct={brakePct}
          longG={displayG}
          running={running}
          extraLabel="TURBO BOOST"
          extraValText={`${boostBar.toFixed(2)} BAR`}
          extraRatio={boostBar / 1.5}
          faceFill="url(#redBarrel)"
          carbon
          needleColor="#ff2a3c"
        />
      );
    }

    // 7. 宽体机 / 战斗机翠绿航电 HUD 玻璃座舱
    if (theme === 'jet-hud') {
      const n1Pct = running ? Math.round(24 + Math.min(1, displaySpeed / 260) * 76) : 0;
      const pitchDeg = Math.max(-14, Math.min(20, displayG * 16));
      return (
        <div className="gauge-stage">
          <svg viewBox="0 0 1200 440" className="gauge-svg" role="img" aria-label="宽体机航电HUD仪表盘">
            <SharedClusterDefs accent="#38bdf8" />
            <AmbientCockpitShell
              accent="#38bdf8"
              brandMark="TURBOFAN · HUD"
              modeText="TO/GA THRUST"
              running={running}
              gear={snap.gear}
            />
            <TelemetryRows
              x={58}
              y={110}
              width={280}
              title="AVIONICS"
              accent="#38bdf8"
              rows={[
                ['N1 FAN', `${n1Pct}%`],
                ['MACH', `M ${(displaySpeed / 1225).toFixed(2)}`],
                ['G-LOAD', `${(1 + displayG).toFixed(2)} G`]
              ]}
            />
            <SegmentedLedBar
              x={860}
              y={120}
              width={282}
              label="THRUST N1"
              valueText={`${n1Pct}%`}
              ratio={n1Pct / 100}
              accent="#38bdf8"
            />
            <SegmentedLedBar
              x={860}
              y={200}
              width={282}
              label="AIRBRAKE"
              valueText={`${brakePct}%`}
              ratio={brakePct / 100}
              accent="#f59e0b"
            />
            {/* 中央航电姿态圆环 */}
            <circle cx="600" cy="216" r="158" fill="none" stroke="#38bdf8" strokeWidth="6" opacity="0.18" />
            <circle cx="600" cy="216" r="154" fill="rgba(4,16,28,0.75)" stroke="#38bdf8" strokeWidth="2.4" />
            <SunburstRays cx={600} cy={216} r={150} count={36} />
            <g transform={`translate(0 ${(-pitchDeg * 2.2).toFixed(1)})`} stroke="#38bdf8" opacity="0.65">
              <line x1="510" y1="180" x2="555" y2="180" strokeWidth="2" />
              <line x1="645" y1="180" x2="690" y2="180" strokeWidth="2" />
              <line x1="480" y1="216" x2="555" y2="216" strokeWidth="2.6" />
              <line x1="645" y1="216" x2="720" y2="216" strokeWidth="2.6" />
              <line x1="510" y1="252" x2="555" y2="252" strokeWidth="2" />
              <line x1="645" y1="252" x2="690" y2="252" strokeWidth="2" />
            </g>
            <text x="600" y="238" textAnchor="middle" fill="#e0f2fe" fontSize="82" fontWeight="900" fontStyle="italic">
              {displaySpeed}
            </text>
            <text x="600" y="274" textAnchor="middle" fill="#38bdf8" fontSize="16" fontWeight="800" letterSpacing="3">
              KM/H · {running ? 'AFTERBURNER READY' : 'GROUND IDLE'}
            </text>
          </svg>
        </div>
      );
    }

    // 8. 默认：AMG GT 熔岩琥珀金 / 地狱猫 SRT 暗夜猩红 / 大众 R 冰蓝流光中置大表
    const isAmg = preset.id === 'amg-gt';
    const isHellcat = preset.id === 'dodge-hellcat';
    const scPsi = isHellcat && running ? Math.max(0, displayLoad * rpmRatio * 14.5) : 0;
    const accent = isAmg ? '#f59e0b' : isHellcat ? '#f43f5e' : '#38bdf8';
    const brandMark = isAmg ? '/////AMG' : isHellcat ? 'SRT · HELLCAT' : 'VW · R SPORT';

    return (
      <CenterHeroTachGauge
        accent={accent}
        brandMark={brandMark}
        modeText={isHellcat ? 'SRT TRACK' : 'SPORT'}
        sourceLabel={sourceLabel}
        rpm={displayRpm}
        maxScaleRpm={maxScaleRpm}
        redlineRpm={preset.redlineRpm}
        speed={displaySpeed}
        gear={snap.gear}
        load={displayLoad}
        brakePct={brakePct}
        longG={displayG}
        running={running}
        extraLabel={isHellcat ? 'SC BOOST' : 'RPM'}
        extraValText={isHellcat ? `${scPsi.toFixed(1)} PSI` : `${Math.round(displayRpm)}`}
        extraRatio={isHellcat ? scPsi / 15 : rpmRatio}
        faceFill={isHellcat ? 'url(#redBarrel)' : 'url(#deepBarrel)'}
        carbon={isHellcat}
        needleColor="#ff3b30"
      />
    );
  };

  return (
    <div
      className={`cluster-card cluster-theme-${theme} ${running && snap.revLimiter ? 'is-redline' : ''} ${popFlash ? 'is-pop' : ''}`}
      style={{ '--accent': preset.accent } as React.CSSProperties}
    >
      <div className="cluster-glow" />

      <div className="cluster-top-meta">
        {renderHeaderBadge()}
        <span className="cluster-car-name">{preset.name}</span>
        <span className={`cluster-status-dot ${running ? 'on' : ''}`}>
          {running ? 'ENGINE ON' : 'STANDBY'}
        </span>
      </div>

      {renderDial()}

      {/* 底部实时遥测条 */}
      <div className="cluster-telemetry-bar">
        <div className="tele-cell">
          <span className="tele-label">{throttleLabel}</span>
          <div className="load-bar-track">
            <div className="load-bar-fill" style={{ width: `${Math.round(displayLoad * 100)}%` }} />
          </div>
        </div>
        <div className="tele-cell center">
          <span className="tele-label">纵向 G 值</span>
          <span className="tele-value">
            {displayG > 0 ? '+' : ''}
            {displayG.toFixed(2)} G
          </span>
        </div>
        <div className="tele-cell right">
          <span className="tele-label">
            {liveZeroTo100 !== null ? '0-100 计时中' : bestZeroTo100 !== null ? '0-100 最佳' : '0-100 计时'}
          </span>
          <span className="tele-value">
            {liveZeroTo100 !== null
              ? `${liveZeroTo100.toFixed(2)}s`
              : bestZeroTo100 !== null
                ? `${bestZeroTo100.toFixed(2)}s`
                : running && zeroTo100Armed
                  ? '待发车'
                  : '--'}
          </span>
        </div>
      </div>

      <div className="shift-hint-row">
        {preset.kind === 'ev-jet' ? (
          <>
            <span>纯电单速直驱</span>
            <span>{stateHint}</span>
            <span>最高 {(preset.redlineRpm / 1000).toFixed(0)}k RPM</span>
          </>
        ) : (
          <>
            <span>动态降挡 {snap.shiftRange[0]}</span>
            <span>{stateHint}</span>
            <span>动态升挡 {snap.shiftRange[1]}</span>
          </>
        )}
      </div>
    </div>
  );
};
