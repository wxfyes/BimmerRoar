import React, { useEffect, useRef } from 'react';
import type { CarPreset, DriveState, GearboxSnapshot, TelemetrySourceType } from '../types/engine';
import {
  arcPath,
  DialTicks,
  GForceRadar,
  MetallicBezel,
  pt,
  RealNeedle,
  SharedClusterDefs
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

/** 195 单缸柴油拖拉机全景机械飞轮仪表（1200×440 满幅复古工业质感） */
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
          wheelRef.current.setAttribute('transform', `rotate(${angleRef.current.toFixed(1)} 955 246)`);
        }
        if (pulleyRef.current) {
          pulleyRef.current.setAttribute('transform', `rotate(${(angleRef.current * 2.1).toFixed(1)} 742 292)`);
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
        <SharedClusterDefs />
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

        {/* 深棕铸铁铆钉底板 */}
        <rect x="10" y="10" width="1180" height="420" rx="26" fill="#14110c" stroke="#5c472c" strokeWidth="3" />
        <rect x="22" y="22" width="1156" height="396" rx="18" fill="none" stroke="rgba(217,119,6,0.18)" strokeWidth="1.5" />
        {[
          [34, 34],
          [1166, 34],
          [34, 406],
          [1166, 406]
        ].map(([rx, ry], idx) => (
          <circle key={idx} cx={rx} cy={ry} r="6.5" fill="#7c6240" stroke="#241a0d" strokeWidth="2" />
        ))}

        {/* 左侧：复古黄铜圈老式机械指针转速表 (0~2400 RPM) */}
        <MetallicBezel cx={230} cy={224} r={168} ringFill="url(#goldRing)" faceFill="url(#porscheYellowFace)" />
        <path d={arcPath(230, 224, 152, 82, 132)} fill="none" stroke="#dc2626" strokeWidth="12" opacity="0.85" />
        <DialTicks
          cx={230}
          cy={224}
          r={162}
          startDeg={-132}
          sweepDeg={264}
          labels={['0', '400', '800', '1200', '1600', '2000', '2400']}
          subdivisions={4}
          redFromIndex={5}
          numberColor="#f5e6c8"
          fontSize={18}
          labelOffset={44}
        />
        <text x="230" y="156" textAnchor="middle" fill="#c7ab7c" fontSize="14" fontWeight="800" letterSpacing="2">
          S195 DIESEL RPM
        </text>
        <rect x="164" y="274" width="132" height="44" rx="8" fill="#090806" stroke="#856436" strokeWidth="1.5" />
        <text x="230" y="304" textAnchor="middle" fill="#fbbf24" fontSize="24" fontWeight="900">
          {running ? Math.round(rpm) : 0}
        </text>
        <RealNeedle cx={230} cy={224} length={134} tail={28} angleDeg={needleDeg} color="#f97316" lit={running} />

        {/* 中央：东方红 S195 复古金属铭牌 + 时速 / 挡位 / 油压水温 */}
        <rect x="442" y="42" width="236" height="58" rx="10" fill="url(#tractorRedHood)" stroke="#f59e0b" strokeWidth="2" />
        <text x="560" y="78" textAnchor="middle" fill="#fef3c7" fontSize="24" fontWeight="900" letterSpacing="4">
          东方红 · S195
        </text>

        <rect x="442" y="118" width="236" height="170" rx="16" fill="#0b0a08" stroke="rgba(217,119,6,0.38)" strokeWidth="1.8" />
        <text x="560" y="148" textAnchor="middle" fill="#a8906a" fontSize="13" fontWeight="700" letterSpacing="2">
          手扶拖拉机时速
        </text>
        <text x="560" y="220" textAnchor="middle" fill="#ffffff" fontSize="72" fontWeight="900">
          {running ? Math.round(speed) : 0}
        </text>
        <text x="560" y="246" textAnchor="middle" fill="#d97706" fontSize="15" fontWeight="800">
          KM/H · {running ? `机械 ${gear} 挡` : '空挡待摇'}
        </text>
        <text x="560" y="274" textAnchor="middle" fill="#9ca3af" fontSize="12" fontWeight="600">
          单缸四冲程 · 每 720° 做功一炮
        </text>

        {/* 底部老式水温与机油压双副表 */}
        <rect x="442" y="304" width="112" height="90" rx="12" fill="#0d0b09" stroke="#5c472c" strokeWidth="1.5" />
        <text x="498" y="328" textAnchor="middle" fill="#a8906a" fontSize="11" fontWeight="700">机油压力</text>
        <text x="498" y="362" textAnchor="middle" fill="#fbbf24" fontSize="22" fontWeight="800">
          {running ? (0.28 + rpmRatio * 0.24).toFixed(2) : '0.00'}
        </text>
        <text x="498" y="382" textAnchor="middle" fill="#78716c" fontSize="10">MPa</text>

        <rect x="566" y="304" width="112" height="90" rx="12" fill="#0d0b09" stroke="#5c472c" strokeWidth="1.5" />
        <text x="622" y="328" textAnchor="middle" fill="#a8906a" fontSize="11" fontWeight="700">水箱水温</text>
        <text x="622" y="362" textAnchor="middle" fill="#34d399" fontSize="22" fontWeight="800">
          {running ? Math.round(78 + load * 16) : 26}°
        </text>
        <text x="622" y="382" textAnchor="middle" fill="#78716c" fontSize="10">水冷蒸发式</text>

        {/* 右侧：真实卧式单缸柴油机传动皮带 + 竖直排气管冒黑烟 + 超大外露旋转铸铁大飞轮 */}
        {/* 竖直铁皮排气管烟囱 */}
        <rect x="1084" y="72" width="32" height="92" rx="4" fill="#374151" stroke="#6b7280" strokeWidth="2.5" />
        <rect x="1076" y="64" width="48" height="12" rx="3" fill="#4b5563" stroke="#9ca3af" strokeWidth="1.5" />
        {running && (
          <g style={{ opacity: smokeOpacity }}>
            <circle cx="1100" cy="54" r={10 + load * 11} fill="#52525b" className="smoke-puff puff-1" />
            <circle cx="1116" cy="36" r={12 + load * 14} fill="#3f3f46" className="smoke-puff puff-2" />
            <circle cx="1088" cy="24" r={14 + load * 13} fill="#27272a" className="smoke-puff puff-3" />
          </g>
        )}

        {/* 三角传动皮带连接副皮带轮与大飞轮 */}
        <line x1="742" y1="252" x2="955" y2="112" stroke="#1f242c" strokeWidth="11" strokeLinecap="round" />
        <line x1="742" y1="332" x2="955" y2="380" stroke="#1f242c" strokeWidth="11" strokeLinecap="round" />

        {/* 副传动小皮带轮 */}
        <g ref={pulleyRef}>
          <circle cx="742" cy="292" r="42" fill="#272c34" stroke="#6b7280" strokeWidth="5" />
          <line x1="704" y1="292" x2="780" y2="292" stroke="#4b5563" strokeWidth="5" />
          <line x1="742" y1="254" x2="742" y2="330" stroke="#4b5563" strokeWidth="5" />
          <circle cx="742" cy="292" r="11" fill="#d97706" />
        </g>

        {/* 超大外露铸铁大飞轮 */}
        <circle cx="955" cy="246" r="144" fill="none" stroke="rgba(217,119,6,0.2)" strokeWidth="8" strokeDasharray="14 10" />
        <g ref={wheelRef}>
          <circle cx="955" cy="246" r="134" fill="url(#castIronWheel)" stroke="#9ca3af" strokeWidth="10" />
          <circle cx="955" cy="246" r="106" fill="#14171d" stroke="#4b5563" strokeWidth="4" />
          {[0, 60, 120, 180, 240, 300].map((deg) => {
            const p = pt(955, 246, 108, deg);
            return <line key={deg} x1="955" y1="246" x2={p.x} y2={p.y} stroke="#64748b" strokeWidth="15" strokeLinecap="round" />;
          })}
          <circle cx="955" cy="126" r="9" fill="#f59e0b" stroke="#111827" strokeWidth="2" />
          <circle cx="955" cy="246" r="32" fill="#374151" stroke="#cbd5e1" strokeWidth="4" />
          <circle cx="955" cy="246" r="12" fill="#d97706" />
        </g>

        <text x="955" y="408" textAnchor="middle" fill="#a8906a" fontSize="13" fontWeight="800" letterSpacing="2">
          外露铸铁大飞轮 · 实时惯性转速联动
        </text>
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
  const redZoneRatio = Math.min(0.92, (preset.redlineRpm * 0.88) / Math.max(1000, maxScaleRpm));

  const isAtRest = !running || (snap.speedKmh < 1.5 && snap.load < 0.08);
  const rawG = running ? snap.accelMs2 / 9.81 : 0;
  const displayG = isAtRest || Math.abs(rawG) < 0.04 ? 0 : rawG;
  const displayLoad = !running ? 0 : isAtRest && snap.load < 0.06 ? 0 : snap.load;
  const displaySpeed = running ? Math.round(snap.speedKmh) : 0;
  const brakePct = running && snap.driveState === 'brake' ? Math.min(100, Math.round(Math.abs(snap.accelMs2) * 12)) : 0;

  const throttleLabel =
    sourceType === 'gps' ? '虚拟油门' : sourceType === 'obd' ? 'OBD 踏板' : '模拟油门';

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
      'hellcat-amg': 'SRT / AMG',
      'jet-hud': 'AVIONICS',
      'tractor-195': 'S195'
    };
    return <span className={`theme-chip theme-${theme}`}>{labelMap[theme] ?? 'SPORT'}</span>;
  };

  const renderDial = () => {
    // 1. 195 拖拉机全景机械飞轮仪表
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

    // 2. BMW i3 原厂 OS8 悬浮曲面双翼纯电仪表
    if (theme === 'bmw-i3') {
      const spdFrac = Math.min(1, displaySpeed / 220);
      const pwrPct = running ? (snap.overrun ? -Math.min(45, Math.round(displaySpeed * 0.4)) : Math.round(displayLoad * 100)) : 0;
      const pwrFrac = Math.max(0, Math.min(1, pwrPct / 100));
      const regenFrac = Math.max(0, Math.min(1, -pwrPct / 50));
      return (
        <div className="gauge-stage">
          <svg viewBox="0 0 1200 440" className="gauge-svg" role="img" aria-label="宝马i3 OS8悬浮曲面纯电仪表">
            <SharedClusterDefs />
            <defs>
              <linearGradient id="os8Blue" x1="0%" y1="100%" x2="100%" y2="0%">
                <stop offset="0%" stopColor="#0284c7" />
                <stop offset="55%" stopColor="#00c2ff" />
                <stop offset="100%" stopColor="#818cf8" />
              </linearGradient>
              <linearGradient id="os8Power" x1="0%" y1="100%" x2="100%" y2="0%">
                <stop offset="0%" stopColor="#38bdf8" />
                <stop offset="65%" stopColor="#6366f1" />
                <stop offset="100%" stopColor="#ec4899" />
              </linearGradient>
            </defs>
            <rect x="10" y="10" width="1180" height="420" rx="28" fill="#060a13" stroke="rgba(0,194,255,0.25)" strokeWidth="2" />

            {/* 左侧斜翼：时速刻度带 (BMW OS8 标志性折角翼) */}
            <path d="M 70 370 L 210 74 L 312 74 L 182 370 Z" fill="rgba(14,165,233,0.07)" stroke="rgba(56,189,248,0.28)" strokeWidth="2" />
            {Array.from({ length: 18 }, (_, i) => {
              const ratio = i / 17;
              const y = 356 - ratio * 268;
              const xL = 86 + ratio * 134;
              const lit = running && ratio <= spdFrac;
              return (
                <line
                  key={i}
                  x1={xL}
                  y1={y}
                  x2={xL + (i % 3 === 0 ? 52 : 30)}
                  y2={y}
                  stroke={lit ? '#00c2ff' : 'rgba(148,163,184,0.22)'}
                  strokeWidth={i % 3 === 0 ? 5 : 3}
                  strokeLinecap="round"
                  filter={lit ? 'url(#cyanGlow)' : undefined}
                />
              );
            })}
            {[0, 60, 120, 180, 220].map((v, i) => {
              const ratio = i / 4;
              return (
                <text key={v} x={246 + ratio * 84} y={358 - ratio * 260} fill="#94a3b8" fontSize="17" fontWeight="700">
                  {v}
                </text>
              );
            })}
            <text x="195" y="404" textAnchor="middle" fill="#38bdf8" fontSize="14" fontWeight="800" letterSpacing="2">
              SPEED KM/H
            </text>

            {/* 中央：OS8 纯电星河引导线 + 超大车速 + IconicSounds 状态 */}
            <path d="M 455 370 L 545 140 M 745 370 L 655 140" stroke="url(#os8Blue)" strokeWidth="2.5" opacity="0.4" />
            <ellipse cx="600" cy="235" rx="145" ry="145" fill="rgba(0,194,255,0.06)" />
            <text x="600" y="92" textAnchor="middle" fill="#38bdf8" fontSize="15" fontWeight="800" letterSpacing="4">
              BMW ICONICSOUNDS ELECTRIC
            </text>
            <text x="600" y="236" textAnchor="middle" fill="#ffffff" fontSize="118" fontWeight="900" letterSpacing="-3">
              {displaySpeed}
            </text>
            <text x="600" y="274" textAnchor="middle" fill="#7dd3fc" fontSize="18" fontWeight="700" letterSpacing="2">
              KM/H · {running ? (snap.overrun ? 'B 动能回收' : 'D 电驱直出') : 'READY'}
            </text>
            {/* 底部声波能量律动条 */}
            <g transform="translate(462 312)">
              {Array.from({ length: 23 }, (_, i) => {
                const dist = Math.abs(i - 11) / 11;
                const h = running ? Math.max(4, Math.round((1 - dist * 0.72) * (10 + displayLoad * 46))) : 4;
                return (
                  <rect
                    key={i}
                    x={i * 12}
                    y={30 - h / 2}
                    width="6"
                    height={h}
                    rx="3"
                    fill={snap.overrun ? '#22d3ee' : '#38bdf8'}
                    opacity={running ? 0.9 : 0.25}
                  />
                );
              })}
            </g>

            {/* 右侧斜翼：eDrive POWER % 功率 / CHARGE 回收条 */}
            <path d="M 1130 370 L 990 74 L 888 74 L 1018 370 Z" fill="rgba(99,102,241,0.08)" stroke="rgba(129,140,248,0.3)" strokeWidth="2" />
            {Array.from({ length: 18 }, (_, i) => {
              const ratio = i / 17;
              const y = 356 - ratio * 268;
              const xR = 1114 - ratio * 134;
              const isChargeZone = i < 4;
              const lit = running && (isChargeZone ? regenFrac >= (3 - i) / 4 : (i - 4) / 13 <= pwrFrac);
              return (
                <line
                  key={i}
                  x1={xR}
                  y1={y}
                  x2={xR - (i % 3 === 0 ? 52 : 30)}
                  y2={y}
                  stroke={lit ? (isChargeZone ? '#2ce8a2' : 'url(#os8Power)') : 'rgba(148,163,184,0.22)'}
                  strokeWidth={i % 3 === 0 ? 5 : 3}
                  strokeLinecap="round"
                />
              );
            })}
            <text x="955" y="128" textAnchor="end" fill="#e2e8f0" fontSize="22" fontWeight="900">100%</text>
            <text x="905" y="255" textAnchor="end" fill="#94a3b8" fontSize="16" fontWeight="700">POWER</text>
            <text x="865" y="348" textAnchor="end" fill="#2ce8a2" fontSize="15" fontWeight="800">CHARGE</text>
            <text x="1005" y="404" textAnchor="middle" fill="#818cf8" fontSize="14" fontWeight="800" letterSpacing="2">
              {pwrPct >= 0 ? `POWER +${pwrPct}%` : `REGEN ${pwrPct}%`}
            </text>
          </svg>
        </div>
      );
    }

    // 3. BMW M 经典双大圆立体炮筒 + 9 颗 M 变色换挡光条 + 中央 M 液晶屏
    if (theme === 'bmw-m') {
      const rpmMaxK = Math.max(7, Math.ceil(preset.redlineRpm / 1000));
      const rpmLabels = Array.from({ length: rpmMaxK + 1 }, (_, i) => i);
      const rpmDeg = -132 + Math.min(1, displayRpm / (rpmMaxK * 1000)) * 264;
      const spdDeg = bmwSpeedAngle(displaySpeed);
      const redStartDeg = -132 + (preset.redlineRpm * 0.88 / (rpmMaxK * 1000)) * 264;
      const shiftLights = 9;
      return (
        <div className="gauge-stage">
          <svg viewBox="0 0 1200 440" className="gauge-svg" role="img" aria-label="宝马M经典双炮筒仪表盘">
            <SharedClusterDefs />
            <rect x="10" y="10" width="1180" height="420" rx="28" fill="#070a10" stroke="rgba(255,255,255,0.08)" strokeWidth="2" />

            {/* 左大炮筒：宝马原厂非线性速度表 (0~330 km/h) */}
            <MetallicBezel cx={246} cy={224} r={182} />
            <DialTicks
              cx={246}
              cy={224}
              r={176}
              startDeg={-132}
              sweepDeg={264}
              labels={BMW_SPEED_MARKS}
              subdivisions={2}
              numberColor="#eef4fc"
              fontSize={18}
              labelOffset={42}
            />
            <text x="246" y="152" textAnchor="middle" fill="#64748b" fontSize="14" fontWeight="800" letterSpacing="2">
              KM/H
            </text>
            {/* 左炮筒底部油门小弧 */}
            <path d={arcPath(246, 224, 108, 140, 220)} fill="none" stroke="rgba(255,255,255,0.08)" strokeWidth="7" strokeLinecap="round" />
            <path
              d={arcPath(246, 224, 108, 220 - Math.max(1, displayLoad * 80), 220)}
              fill="none"
              stroke="#00a8ff"
              strokeWidth="7"
              strokeLinecap="round"
            />
            <text x="246" y="352" textAnchor="middle" fill="#66d1ff" fontSize="13" fontWeight="800">
              GAS {Math.round(displayLoad * 100)}%
            </text>
            <RealNeedle cx={246} cy={224} length={146} tail={32} angleDeg={spdDeg} color="#ff3b30" lit={running} />

            {/* 中央：BMW M 专属高清 TFT 液晶屏 */}
            <rect x="466" y="54" width="268" height="332" rx="18" fill="#05080f" stroke="rgba(0,168,255,0.28)" strokeWidth="1.8" />
            {/* M 三色顶条 */}
            <rect x="546" y="68" width="34" height="6" rx="2" fill="#00a8ff" />
            <rect x="583" y="68" width="34" height="6" rx="2" fill="#2c5aff" />
            <rect x="620" y="68" width="34" height="6" rx="2" fill="#ff2244" />

            <text x="600" y="156" textAnchor="middle" fill="#ffffff" fontSize="76" fontWeight="900" fontStyle="italic">
              {!running ? 'P' : `M${snap.gear}`}
            </text>
            <text x="600" y="190" textAnchor="middle" fill="#66d1ff" fontSize="24" fontWeight="800">
              {displaySpeed} <tspan fontSize="14" fill="#8b97ad">km/h</tspan>
            </text>
            <text x="600" y="218" textAnchor="middle" fill="#cbd5e1" fontSize="16" fontWeight="700">
              {Math.round(displayRpm)} RPM
            </text>

            {/* 中央下方：实时 G 值靶盘 */}
            <GForceRadar cx={600} cy={306} r={54} longG={displayG} accent="#00a8ff" />
            <text x="600" y="376" textAnchor="middle" fill="#94a3b8" fontSize="12" fontWeight="700">
              {displayG >= 0 ? '+' : ''}
              {displayG.toFixed(2)} G · {stateHint}
            </text>

            {/* 右大炮筒：宝马 M 转速表 + 顶部外圈 9 颗变色换挡灯槽 */}
            <MetallicBezel cx={954} cy={224} r={182} />
            {/* 顶部 M 换挡灯带 */}
            {Array.from({ length: shiftLights }, (_, i) => {
              const deg = (i - 4) * 7.5;
              const p1 = pt(954, 224, 198, deg - 2.2);
              const p2 = pt(954, 224, 198, deg + 2.2);
              const thr = 0.66 + i * 0.036;
              const lit = running && rpmRatio >= thr;
              const col = i < 4 ? '#facc15' : i < 7 ? '#fb923c' : '#ff2244';
              return (
                <line
                  key={i}
                  x1={p1.x}
                  y1={p1.y}
                  x2={p2.x}
                  y2={p2.y}
                  stroke={lit ? col : 'rgba(255,255,255,0.12)'}
                  strokeWidth="6"
                  strokeLinecap="round"
                />
              );
            })}
            <path d={arcPath(954, 224, 166, redStartDeg, 132)} fill="none" stroke="#ff2244" strokeWidth="10" opacity="0.88" />
            <DialTicks
              cx={954}
              cy={224}
              r={176}
              startDeg={-132}
              sweepDeg={264}
              labels={rpmLabels}
              subdivisions={4}
              redFromIndex={Math.floor(preset.redlineRpm * 0.88 / 1000)}
              numberColor="#eef4fc"
              fontSize={22}
              labelOffset={44}
            />
            <text x="954" y="152" textAnchor="middle" fill="#64748b" fontSize="14" fontWeight="800" letterSpacing="2">
              1/min ×1000
            </text>
            <text x="954" y="346" textAnchor="middle" fill="#f87171" fontSize="14" fontWeight="800">
              ///M POWER
            </text>
            <RealNeedle cx={954} cy={224} length={146} tail={32} angleDeg={rpmDeg} color="#ff3b30" lit={running} />
          </svg>
        </div>
      );
    }

    // 4. 保时捷 911 GT3 / Turbo S 经典中置超大转速表 + 左右液晶副屏
    if (theme === 'porsche') {
      const rpmMaxK = Math.max(8, Math.ceil(preset.redlineRpm / 1000));
      const labels = Array.from({ length: rpmMaxK + 1 }, (_, i) => i);
      const needleDeg = -125 + Math.min(1, displayRpm / (rpmMaxK * 1000)) * 250;
      const redStartDeg = -125 + (preset.redlineRpm * 0.88 / (rpmMaxK * 1000)) * 250;
      return (
        <div className="gauge-stage">
          <svg viewBox="0 0 1200 440" className="gauge-svg" role="img" aria-label="保时捷中置大转速表仪表">
            <SharedClusterDefs />
            <rect x="10" y="10" width="1180" height="420" rx="28" fill="#09090b" stroke="rgba(234,179,8,0.3)" strokeWidth="2" />

            {/* 左侧液晶翼屏：油门 / 刹车 / 转速数字 */}
            <rect x="34" y="66" width="318" height="308" rx="22" fill="#0d0f14" stroke="rgba(255,255,255,0.12)" strokeWidth="1.5" />
            <text x="64" y="112" fill="#facc15" fontSize="15" fontWeight="800" letterSpacing="2">TELEMETRY</text>
            <text x="64" y="160" fill="#94a3b8" fontSize="14" fontWeight="700">THROTTLE</text>
            <text x="322" y="160" textAnchor="end" fill="#ffffff" fontSize="18" fontWeight="800">{Math.round(displayLoad * 100)}%</text>
            <rect x="64" y="172" width="258" height="14" rx="7" fill="rgba(255,255,255,0.08)" />
            <rect x="64" y="172" width={Math.round(displayLoad * 258)} height="14" rx="7" fill="#eab308" />

            <text x="64" y="232" fill="#94a3b8" fontSize="14" fontWeight="700">BRAKE</text>
            <text x="322" y="232" textAnchor="end" fill="#f87171" fontSize="18" fontWeight="800">{brakePct}%</text>
            <rect x="64" y="244" width="258" height="14" rx="7" fill="rgba(255,255,255,0.08)" />
            <rect x="64" y="244" width={Math.round((brakePct / 100) * 258)} height="14" rx="7" fill="#ef4444" />

            <line x1="64" y1="292" x2="322" y2="292" stroke="rgba(255,255,255,0.09)" />
            <text x="64" y="330" fill="#94a3b8" fontSize="13" fontWeight="700">ENGINE RPM</text>
            <text x="322" y="334" textAnchor="end" fill="#f8fafc" fontSize="26" fontWeight="900">{Math.round(displayRpm)}</text>

            {/* 右侧液晶翼屏：保时捷实时 G 值雷达 */}
            <rect x="848" y="66" width="318" height="308" rx="22" fill="#0d0f14" stroke="rgba(255,255,255,0.12)" strokeWidth="1.5" />
            <text x="1007" y="106" textAnchor="middle" fill="#facc15" fontSize="15" fontWeight="800" letterSpacing="2">
              G-FORCE MONITOR
            </text>
            <GForceRadar cx={1007} cy={224} r={88} longG={displayG} accent="#facc15" />
            <text x="1007" y="346" textAnchor="middle" fill="#ffffff" fontSize="22" fontWeight="900">
              {displayG >= 0 ? '+' : ''}
              {displayG.toFixed(2)} G
            </text>

            {/* 中央超大标志性保时捷金属大转速表 */}
            <MetallicBezel cx={600} cy={224} r={198} ringFill="url(#goldRing)" faceFill="url(#porscheYellowFace)" />
            {/* 红线斜纹区 */}
            <path d={arcPath(600, 224, 178, redStartDeg, 125)} fill="none" stroke="#dc2626" strokeWidth="14" />
            <path d={arcPath(600, 224, 162, redStartDeg, 125)} fill="none" stroke="rgba(220,38,38,0.45)" strokeWidth="8" strokeDasharray="5 5" />
            <DialTicks
              cx={600}
              cy={224}
              r={190}
              startDeg={-125}
              sweepDeg={250}
              labels={labels}
              subdivisions={5}
              redFromIndex={Math.floor(preset.redlineRpm * 0.88 / 1000)}
              numberColor="#fef9c3"
              fontSize={24}
              labelOffset={46}
            />
            <text x="600" y="138" textAnchor="middle" fill="#fde047" fontSize="16" fontWeight="900" letterSpacing="4">
              {preset.id === 'porsche-gt3rs' ? 'GT3 RS' : preset.id === 'porsche-turbos' ? 'TURBO S' : 'PORSCHE GTS'}
            </text>
            {/* 标志性中置黑底液晶时速与 PDK 挡位窗 */}
            <rect x="520" y="268" width="160" height="94" rx="12" fill="#06070a" stroke="rgba(250,204,21,0.45)" strokeWidth="1.8" />
            <text x="600" y="324" textAnchor="middle" fill="#ffffff" fontSize="48" fontWeight="900">{displaySpeed}</text>
            <text x="600" y="349" textAnchor="middle" fill="#facc15" fontSize="15" fontWeight="800" letterSpacing="1">
              {!running ? 'P' : `PDK ${snap.gear}`} · KM/H
            </text>
            <RealNeedle cx={600} cy={224} length={162} tail={34} angleDeg={needleDeg} color="#ef4444" lit={running} />
          </svg>
        </div>
      );
    }

    // 5. 超跑全宽战斗折线仪（兰博基尼 SVJ / STO / Temerario / 法拉利 458 / 迈凯伦 765LT）
    if (theme === 'supercar') {
      const segs = 36;
      const activeSegs = running ? Math.round(rpmRatio * segs) : 0;
      const leds = 12;
      const activeLeds = running && rpmRatio > 0.56 ? Math.ceil(((rpmRatio - 0.56) / 0.44) * leds) : 0;
      const rpmMaxK = Math.ceil(preset.redlineRpm / 1000);
      return (
        <div className="gauge-stage">
          <svg viewBox="0 0 1200 440" className="gauge-svg" role="img" aria-label="超跑战斗全宽折线仪表">
            <SharedClusterDefs />
            <rect x="10" y="10" width="1180" height="420" rx="28" fill="#06080d" stroke="rgba(255,255,255,0.1)" strokeWidth="2" />
            <rect x="16" y="16" width="1168" height="408" rx="22" fill="url(#carbonPattern)" opacity="0.32" />

            {/* 顶部 12 颗 F1 方向盘式换挡爆闪 LED */}
            {Array.from({ length: leds }, (_, i) => {
              const lit = i < activeLeds;
              const col = i < 4 ? '#22c55e' : i < 8 ? '#f59e0b' : '#ff1e42';
              return (
                <rect
                  key={i}
                  x={228 + i * 64}
                  y="32"
                  width="48"
                  height="14"
                  rx="4"
                  fill={lit ? col : 'rgba(255,255,255,0.08)'}
                  style={lit ? { filter: `drop-shadow(0 0 10px ${col})` } : undefined}
                />
              );
            })}

            {/* 全宽 36 格战机折线刀锋转速带 */}
            {Array.from({ length: segs }, (_, i) => {
              const lit = i < activeSegs;
              const isSlope = i < 12;
              const x = 66 + i * 29.8;
              const y = isSlope ? 204 - i * 11 : 74;
              const h = isSlope ? 46 + i * 2.2 : 76;
              const r = i / (segs - 1);
              const col = r >= redZoneRatio ? '#ff1e42' : r >= 0.72 ? '#ff8c1a' : preset.accent;
              return (
                <polygon
                  key={i}
                  points={`${x},${y + h} ${x + 21},${y + h} ${x + 28},${y} ${x + 7},${y}`}
                  fill={lit ? col : 'rgba(255,255,255,0.07)'}
                  style={lit && r >= 0.65 ? { filter: `drop-shadow(0 0 8px ${col})` } : undefined}
                />
              );
            })}
            {/* 刻度数字标尺 */}
            {Array.from({ length: rpmMaxK + 1 }, (_, k) => {
              const idx = Math.round((k / rpmMaxK) * (segs - 1));
              const isSlope = idx < 12;
              const x = 78 + idx * 29.8;
              const y = isSlope ? 276 - idx * 10.5 : 176;
              return (
                <text
                  key={k}
                  x={x}
                  y={y}
                  textAnchor="middle"
                  fill={k / rpmMaxK >= redZoneRatio ? '#ff3b5c' : '#cbd5e1'}
                  fontSize="18"
                  fontWeight="900"
                  fontStyle="italic"
                >
                  {k}
                </text>
              );
            })}

            {/* 左下战斗时速区 */}
            <polygon points="56,284 420,284 390,404 56,404" fill="rgba(15,23,42,0.75)" stroke="rgba(255,255,255,0.12)" strokeWidth="1.5" />
            <text x="225" y="366" textAnchor="middle" fill="#ffffff" fontSize="82" fontWeight="900" fontStyle="italic">
              {displaySpeed}
            </text>
            <text x="225" y="394" textAnchor="middle" fill="#94a3b8" fontSize="14" fontWeight="800" letterSpacing="3">
              SPEED KM/H
            </text>

            {/* 中央超大碳纤维六边形挡位 */}
            <polygon
              points="600,206 704,254 704,358 600,406 496,358 496,254"
              fill="#090c14"
              stroke={snap.revLimiter && running ? '#ff2244' : preset.accent}
              strokeWidth="4"
            />
            <text x="600" y="334" textAnchor="middle" fill="#ffffff" fontSize="92" fontWeight="900" fontStyle="italic">
              {!running ? 'N' : snap.gear}
            </text>
            <text x="600" y="376" textAnchor="middle" fill={preset.accent} fontSize="15" fontWeight="900" letterSpacing="3">
              CORSA GEAR
            </text>

            {/* 右下：G 值靶盘 + RPM 数字 */}
            <polygon points="780,284 1144,284 1144,404 810,404" fill="rgba(15,23,42,0.75)" stroke="rgba(255,255,255,0.12)" strokeWidth="1.5" />
            <GForceRadar cx={878} cy={344} r={46} longG={displayG} accent={preset.accent} />
            <text x="1032" y="338" textAnchor="middle" fill="#ffffff" fontSize="36" fontWeight="900" fontStyle="italic">
              {Math.round(displayRpm)}
            </text>
            <text x="1032" y="364" textAnchor="middle" fill="#94a3b8" fontSize="13" fontWeight="800" letterSpacing="2">
              RPM · RED {(preset.redlineRpm / 1000).toFixed(1)}K
            </text>
            <text x="1032" y="388" textAnchor="middle" fill={preset.accent} fontSize="13" fontWeight="800">
              {displayG >= 0 ? '+' : ''}
              {displayG.toFixed(2)} G
            </text>
          </svg>
        </div>
      );
    }

    // 6. 日产 GT-R R35 NISMO 专属碳纤维红环双表 + 双涡轮 Boost 屏
    if (theme === 'gtr-nismo') {
      const rpmDeg = -130 + Math.min(1, displayRpm / 8000) * 260;
      const spdDeg = -130 + Math.min(1, displaySpeed / 340) * 260;
      const boostRatio = running && !snap.overrun ? Math.min(1, displayLoad * (0.32 + 0.68 * rpmRatio)) : 0;
      const boostBar = (boostRatio * 1.55).toFixed(2);
      return (
        <div className="gauge-stage">
          <svg viewBox="0 0 1200 440" className="gauge-svg" role="img" aria-label="日产GT-R R35 NISMO碳纤维仪表">
            <SharedClusterDefs />
            <rect x="10" y="10" width="1180" height="420" rx="28" fill="#09070a" stroke="rgba(225,29,72,0.35)" strokeWidth="2" />

            {/* 左大表：NISMO 标志性红环碳纤维转速表 (0~8000 RPM) */}
            <MetallicBezel cx={246} cy={224} r={182} ringFill="url(#crimsonRing)" faceFill="url(#redBarrel)" carbon />
            <path d={arcPath(246, 224, 168, 92, 130)} fill="none" stroke="#ff1e42" strokeWidth="12" />
            <DialTicks
              cx={246}
              cy={224}
              r={176}
              startDeg={-130}
              sweepDeg={260}
              labels={[0, 1, 2, 3, 4, 5, 6, 7, 8]}
              subdivisions={5}
              redFromIndex={7}
              numberColor="#ffffff"
              fontSize={23}
              labelOffset={44}
              italic
            />
            <text x="246" y="148" textAnchor="middle" fill="#fb7185" fontSize="16" fontWeight="900" letterSpacing="3">
              NISMO · ×1000
            </text>
            <rect x="190" y="308" width="112" height="36" rx="7" fill="#0b080a" stroke="rgba(225,29,72,0.5)" />
            <text x="246" y="333" textAnchor="middle" fill="#f8fafc" fontSize="20" fontWeight="800">{Math.round(displayRpm)}</text>
            <RealNeedle cx={246} cy={224} length={148} tail={32} angleDeg={rpmDeg} color="#ff1e42" lit={running} />

            {/* 中央：GT-R 多功能双涡轮 Boost + 橙色 LCD 挡位 + G 值屏 */}
            <rect x="466" y="42" width="268" height="356" rx="18" fill="#07090e" stroke="rgba(225,29,72,0.45)" strokeWidth="2" />
            <text x="600" y="72" textAnchor="middle" fill="#fb7185" fontSize="14" fontWeight="900" letterSpacing="3">
              VR38DETT TWIN TURBO
            </text>
            {/* 涡轮增压半圆表 */}
            <path d={arcPath(600, 160, 74, -90, 90)} fill="none" stroke="rgba(255,255,255,0.1)" strokeWidth="12" strokeLinecap="round" />
            <path
              d={arcPath(600, 160, 74, -90, -90 + Math.max(2, boostRatio * 180))}
              fill="none"
              stroke="#e11d48"
              strokeWidth="12"
              strokeLinecap="round"
            />
            <text x="600" y="144" textAnchor="middle" fill="#ffffff" fontSize="28" fontWeight="900">+{boostBar}</text>
            <text x="600" y="166" textAnchor="middle" fill="#94a3b8" fontSize="12" fontWeight="700">BOOST BAR</text>

            {/* 经典 GT-R 橙红大挡位 */}
            <rect x="540" y="186" width="120" height="84" rx="12" fill="#18080c" stroke="#e11d48" strokeWidth="2" />
            <text x="600" y="250" textAnchor="middle" fill="#ff5b37" fontSize="62" fontWeight="900">
              {!running ? 'P' : snap.gear}
            </text>

            {/* 底部 G 值雷达 */}
            <GForceRadar cx={600} cy={334} r={46} longG={displayG} accent="#e11d48" />

            {/* 右大表：340 KM/H 碳纤维速度表 */}
            <MetallicBezel cx={954} cy={224} r={182} ringFill="url(#chromeRing)" faceFill="url(#deepBarrel)" carbon />
            <DialTicks
              cx={954}
              cy={224}
              r={176}
              startDeg={-130}
              sweepDeg={260}
              labels={[0, 40, 80, 120, 160, 200, 240, 280, 320, 340]}
              subdivisions={4}
              numberColor="#f8fafc"
              fontSize={18}
              labelOffset={44}
              italic
            />
            <text x="954" y="148" textAnchor="middle" fill="#94a3b8" fontSize="15" fontWeight="800" letterSpacing="2">
              KM/H
            </text>
            <rect x="898" y="308" width="112" height="36" rx="7" fill="#090c14" stroke="rgba(255,255,255,0.2)" />
            <text x="954" y="333" textAnchor="middle" fill="#ffffff" fontSize="22" fontWeight="900">{displaySpeed}</text>
            <RealNeedle cx={954} cy={224} length={148} tail={32} angleDeg={spdDeg} color="#f8fafc" lit={running} />
          </svg>
        </div>
      );
    }

    // 7. 宽体客机 PFD + 双发 EICAS 航电玻璃座舱（宽体机起飞）
    if (theme === 'jet-hud') {
      const n1Pct = Math.round(Math.min(104, (displayRpm / Math.max(1000, preset.redlineRpm)) * 100));
      const knots = Math.round(displaySpeed * 0.539957);
      const pitchOffset = Math.max(-44, Math.min(48, displayG * 56 + displayLoad * 18));
      const n1Deg = -130 + Math.min(1, n1Pct / 104) * 260;
      const egt = Math.round(running ? 410 + n1Pct * 4.8 : 25);
      return (
        <div className="gauge-stage">
          <svg viewBox="0 0 1200 440" className="gauge-svg" role="img" aria-label="宽体客机PFD与双发EICAS航电座舱">
            <SharedClusterDefs />
            <rect x="10" y="10" width="1180" height="420" rx="26" fill="#040d14" stroke="rgba(56,189,248,0.35)" strokeWidth="2.5" />

            {/* 左侧：主飞行显示器 PFD */}
            <rect x="36" y="34" width="540" height="372" rx="18" fill="#06131d" stroke="rgba(56,189,248,0.35)" strokeWidth="2" />
            <text x="306" y="64" textAnchor="middle" fill="#38bdf8" fontSize="14" fontWeight="800" letterSpacing="3">
              PRIMARY FLIGHT DISPLAY · {running ? (displayLoad > 0.65 ? 'TO/GA' : 'CRUISE') : 'STBY'}
            </text>

            {/* 空速带 */}
            <rect x="56" y="82" width="102" height="296" rx="10" fill="rgba(14,165,233,0.1)" stroke="rgba(56,189,248,0.35)" />
            <text x="107" y="108" textAnchor="middle" fill="#38bdf8" fontSize="12" fontWeight="800">IAS KT</text>
            <text x="107" y="236" textAnchor="middle" fill="#ffffff" fontSize="38" fontWeight="900">{knots}</text>
            <text x="107" y="266" textAnchor="middle" fill="#7dd3fc" fontSize="15" fontWeight="700">{displaySpeed} km/h</text>
            <text x="107" y="360" textAnchor="middle" fill="#22d3ee" fontSize="13" fontWeight="800">M {(displaySpeed / 1235).toFixed(2)}</text>

            {/* 中央人工地平线 */}
            <clipPath id="pfdClip">
              <rect x="176" y="82" width="260" height="296" rx="14" />
            </clipPath>
            <g clipPath="url(#pfdClip)">
              <rect x="176" y="82" width="260" height={148 + pitchOffset} fill="#0c4a6e" />
              <rect x="176" y={230 + pitchOffset} width="260" height="200" fill="#78350f" />
              <line x1="176" y1={230 + pitchOffset} x2="436" y2={230 + pitchOffset} stroke="#ffffff" strokeWidth="3" />
              {[-20, -10, 10, 20].map((deg) => (
                <g key={deg}>
                  <line x1="256" y1={230 + pitchOffset - deg * 4} x2="356" y2={230 + pitchOffset - deg * 4} stroke="rgba(255,255,255,0.65)" strokeWidth="2" />
                  <text x="242" y={234 + pitchOffset - deg * 4} textAnchor="end" fill="#e0f2fe" fontSize="12" fontWeight="700">{Math.abs(deg)}</text>
                </g>
              ))}
            </g>
            <rect x="176" y="82" width="260" height="296" rx="14" fill="none" stroke="rgba(56,189,248,0.5)" strokeWidth="2" />
            <path d="M 248 230 L 290 230 L 296 242 M 364 230 L 322 230 L 316 242" fill="none" stroke="#fbbf24" strokeWidth="4" strokeLinecap="round" />
            <circle cx="306" cy="230" r="4" fill="#fbbf24" />

            {/* 右侧高度/G值带 */}
            <rect x="454" y="82" width="102" height="296" rx="10" fill="rgba(14,165,233,0.1)" stroke="rgba(56,189,248,0.35)" />
            <text x="505" y="108" textAnchor="middle" fill="#38bdf8" fontSize="12" fontWeight="800">PITCH G</text>
            <text x="505" y="236" textAnchor="middle" fill="#ffffff" fontSize="30" fontWeight="900">{displayG.toFixed(2)}</text>
            <text x="505" y="266" textAnchor="middle" fill="#7dd3fc" fontSize="13" fontWeight="700">HDG 270°</text>

            {/* 右侧：双发 EICAS 涡扇引擎监控屏 (ENG 1 + ENG 2) */}
            <rect x="604" y="34" width="560" height="372" rx="18" fill="#06131d" stroke="rgba(56,189,248,0.35)" strokeWidth="2" />
            <text x="884" y="64" textAnchor="middle" fill="#38bdf8" fontSize="14" fontWeight="800" letterSpacing="3">
              TWIN TURBOFAN EICAS · N1 THRUST
            </text>

            {[
              { cx: 746, title: 'ENG 1 (LEFT)' },
              { cx: 1022, title: 'ENG 2 (RIGHT)' }
            ].map((eng, idx) => (
              <g key={idx}>
                <MetallicBezel cx={eng.cx} cy={208} r={116} ringFill="url(#chromeRing)" faceFill="url(#deepBarrel)" />
                <path d={arcPath(eng.cx, 208, 102, -130, -130 + Math.max(2, (n1Pct / 104) * 260))} fill="none" stroke={n1Pct > 90 ? '#f59e0b' : '#22d3ee'} strokeWidth="10" strokeLinecap="round" />
                <DialTicks
                  cx={eng.cx}
                  cy={208}
                  r={110}
                  startDeg={-130}
                  sweepDeg={260}
                  labels={[0, 20, 40, 60, 80, 100]}
                  subdivisions={2}
                  redFromIndex={5}
                  fontSize={14}
                  labelOffset={30}
                />
                <RealNeedle cx={eng.cx} cy={208} length={92} tail={20} angleDeg={n1Deg} color="#22d3ee" lit={running} />
                <text x={eng.cx} y="274" textAnchor="middle" fill="#ffffff" fontSize="26" fontWeight="900">{n1Pct}%</text>
                <text x={eng.cx} y="358" textAnchor="middle" fill="#7dd3fc" fontSize="14" fontWeight="800">{eng.title}</text>
                <text x={eng.cx} y="382" textAnchor="middle" fill="#fbbf24" fontSize="14" fontWeight="700">EGT {egt} °C</text>
              </g>
            ))}
          </svg>
        </div>
      );
    }

    // 8. 道奇地狱猫 Hellcat / AMG / 高尔夫 R/GTI 深红炮筒双大圆表 + 7 寸性能中屏
    const rpmMaxK = Math.max(7, Math.ceil(preset.redlineRpm / 1000));
    const rpmLabels = Array.from({ length: rpmMaxK + 1 }, (_, i) => i);
    const rpmDeg = -130 + Math.min(1, displayRpm / (rpmMaxK * 1000)) * 260;
    const spdDeg = -130 + Math.min(1, displaySpeed / 320) * 260;
    const redStartDeg = -130 + (preset.redlineRpm * 0.88 / (rpmMaxK * 1000)) * 260;
    const boostRatio = running && !snap.overrun ? Math.min(1, displayLoad * (0.35 + 0.65 * rpmRatio)) : 0;
    const boostPsi = (boostRatio * (preset.sound.supercharger > 0 ? 14.5 : 22.0)).toFixed(1);

    return (
      <div className="gauge-stage">
        <svg viewBox="0 0 1200 440" className="gauge-svg" role="img" aria-label="美式与AMG深红炮筒双圆仪表">
          <SharedClusterDefs />
          <rect x="10" y="10" width="1180" height="420" rx="28" fill="#0b0608" stroke="rgba(244,63,94,0.28)" strokeWidth="2" />

          {/* 左大炮筒：深红金属转速表 */}
          <MetallicBezel cx={246} cy={224} r={182} ringFill="url(#crimsonRing)" faceFill="url(#redBarrel)" />
          <path d={arcPath(246, 224, 166, redStartDeg, 130)} fill="none" stroke="#ff1e42" strokeWidth="12" />
          <DialTicks
            cx={246}
            cy={224}
            r={176}
            startDeg={-130}
            sweepDeg={260}
            labels={rpmLabels}
            subdivisions={5}
            redFromIndex={Math.floor(preset.redlineRpm * 0.88 / 1000)}
            numberColor="#ffffff"
            fontSize={23}
            labelOffset={44}
            italic
          />
          <text x="246" y="150" textAnchor="middle" fill="#fda4af" fontSize="15" fontWeight="900" letterSpacing="2">
            RPM ×1000
          </text>
          <rect x="190" y="308" width="112" height="36" rx="7" fill="#0d0608" stroke="rgba(244,63,94,0.45)" />
          <text x="246" y="333" textAnchor="middle" fill="#ffffff" fontSize="20" fontWeight="800">{Math.round(displayRpm)}</text>
          <RealNeedle cx={246} cy={224} length={148} tail={32} angleDeg={rpmDeg} color="#ff2a3c" lit={running} />

          {/* 中央 7 寸 SRT / AMG 性能液晶屏 */}
          <rect x="466" y="42" width="268" height="356" rx="18" fill="#07080d" stroke="rgba(255,255,255,0.16)" strokeWidth="2" />
          <text x="600" y="72" textAnchor="middle" fill={preset.accent} fontSize="14" fontWeight="900" letterSpacing="3">
            {preset.sound.supercharger > 0 ? 'SUPERCHARGER PSI' : 'TURBO BOOST PSI'}
          </text>
          <rect x="494" y="88" width="212" height="14" rx="7" fill="rgba(255,255,255,0.08)" />
          <rect x="494" y="88" width={Math.round(boostRatio * 212)} height="14" rx="7" fill={preset.accent} />
          <text x="600" y="128" textAnchor="middle" fill="#ffffff" fontSize="24" fontWeight="900">+{boostPsi} PSI</text>

          {/* 大挡位窗 */}
          <rect x="536" y="146" width="128" height="92" rx="14" fill="rgba(255,255,255,0.04)" stroke={preset.accent} strokeWidth="2" />
          <text x="600" y="216" textAnchor="middle" fill="#ffffff" fontSize="68" fontWeight="900" fontStyle="italic">
            {!running ? 'P' : snap.gear}
          </text>

          {/* G 值雷达 */}
          <GForceRadar cx={600} cy={318} r={54} longG={displayG} accent={preset.accent} />
          <text x="600" y="388" textAnchor="middle" fill="#94a3b8" fontSize="12" fontWeight="700">
            {displayG >= 0 ? '+' : ''}
            {displayG.toFixed(2)} G · {stateHint}
          </text>

          {/* 右大炮筒：320 KM/H 速度表 */}
          <MetallicBezel cx={954} cy={224} r={182} ringFill="url(#crimsonRing)" faceFill="url(#redBarrel)" />
          <DialTicks
            cx={954}
            cy={224}
            r={176}
            startDeg={-130}
            sweepDeg={260}
            labels={[0, 40, 80, 120, 160, 200, 240, 280, 320]}
            subdivisions={4}
            numberColor="#ffffff"
            fontSize={19}
            labelOffset={44}
            italic
          />
          <text x="954" y="150" textAnchor="middle" fill="#fda4af" fontSize="15" fontWeight="900" letterSpacing="2">
            KM/H
          </text>
          <rect x="898" y="308" width="112" height="36" rx="7" fill="#0d0608" stroke="rgba(244,63,94,0.45)" />
          <text x="954" y="333" textAnchor="middle" fill="#ffffff" fontSize="22" fontWeight="900">{displaySpeed}</text>
          <RealNeedle cx={954} cy={224} length={148} tail={32} angleDeg={spdDeg} color="#ff2a3c" lit={running} />
        </svg>
      </div>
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
