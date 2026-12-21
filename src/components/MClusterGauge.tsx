import React from 'react';
import type { CarPreset, GearboxSnapshot } from '../types/engine';

interface Props {
  preset: CarPreset;
  snap: GearboxSnapshot;
  running: boolean;
  popFlash: boolean;
  bestZeroTo100: number | null;
  liveZeroTo100: number | null;
}

export const MClusterGauge: React.FC<Props> = ({
  preset,
  snap,
  running,
  popFlash,
  bestZeroTo100,
  liveZeroTo100
}) => {
  const maxScaleRpm = Math.ceil(preset.redlineRpm / 1000) * 1000;
  const rpmRatio = Math.max(0, Math.min(1, snap.rpm / maxScaleRpm));
  const redZoneRatio = Math.min(0.92, (preset.redlineRpm * 0.88) / maxScaleRpm);
  const gForce = snap.accelMs2 / 9.81;

  // 240° 仪表圆弧计算
  const radius = 122;
  const cx = 160;
  const cy = 148;
  const startAngle = 150;
  const sweepAngle = 240;

  const polarToCartesian = (angleDeg: number, r = radius) => {
    const rad = ((angleDeg - 0) * Math.PI) / 180;
    return {
      x: cx + r * Math.cos(rad),
      y: cy + r * Math.sin(rad)
    };
  };

  const describeArc = (fromDeg: number, toDeg: number, r = radius) => {
    const start = polarToCartesian(fromDeg, r);
    const end = polarToCartesian(toDeg, r);
    const largeArc = toDeg - fromDeg > 180 ? 1 : 0;
    return `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} A ${r} ${r} 0 ${largeArc} 1 ${end.x.toFixed(1)} ${end.y.toFixed(1)}`;
  };

  const endDeg = startAngle + sweepAngle;
  const activeDeg = startAngle + sweepAngle * Math.max(0.01, rpmRatio);
  const redStartDeg = startAngle + sweepAngle * redZoneRatio;

  const tickCount = Math.ceil(preset.redlineRpm / 1000);
  const ticks = Array.from({ length: tickCount + 1 }, (_, i) => i);

  return (
    <div
      className={`cluster-card ${snap.revLimiter ? 'is-redline' : ''} ${popFlash ? 'is-pop' : ''}`}
      style={{ '--accent': preset.accent } as React.CSSProperties}
    >
      <div className="cluster-glow" />

      <div className="cluster-top-meta">
        <div className="m-stripes" aria-hidden="true">
          <span className="s1" />
          <span className="s2" />
          <span className="s3" />
        </div>
        <span className="cluster-car-name">{preset.name}</span>
        <span className={`cluster-status-dot ${running ? 'on' : ''}`}>
          {running ? 'ENGINE ON' : 'STANDBY'}
        </span>
      </div>

      <div className="gauge-wrap">
        <svg viewBox="0 0 320 245" className="gauge-svg" role="img" aria-label="发动机转速与车速仪表">
          <defs>
            <linearGradient id="mRpmGrad" x1="0%" y1="100%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#00a8ff" />
              <stop offset="58%" stopColor="#3b6bff" />
              <stop offset="84%" stopColor="#ff6b2b" />
              <stop offset="100%" stopColor="#ff2244" />
            </linearGradient>
          </defs>

          {/* 背景槽 */}
          <path d={describeArc(startAngle, endDeg)} className="gauge-track" />

          {/* 红线预警底段 */}
          <path d={describeArc(redStartDeg, endDeg)} className="gauge-redzone" />

          {/* 实时转速高亮弧 */}
          {running && (
            <path
              d={describeArc(startAngle, activeDeg)}
              className="gauge-fill"
              stroke="url(#mRpmGrad)"
            />
          )}

          {/* 刻度与数字 */}
          {ticks.map((k) => {
            const ratio = Math.min(1, (k * 1000) / maxScaleRpm);
            const deg = startAngle + sweepAngle * ratio;
            const p1 = polarToCartesian(deg, radius - 14);
            const p2 = polarToCartesian(deg, radius - 22);
            const pt = polarToCartesian(deg, radius - 35);
            const isRed = ratio >= redZoneRatio;
            return (
              <g key={k}>
                <line
                  x1={p1.x}
                  y1={p1.y}
                  x2={p2.x}
                  y2={p2.y}
                  className={`gauge-tick ${isRed ? 'red' : ''}`}
                />
                <text
                  x={pt.x}
                  y={pt.y + 4}
                  textAnchor="middle"
                  className={`gauge-tick-label ${isRed ? 'red' : ''}`}
                >
                  {k}
                </text>
              </g>
            );
          })}
        </svg>

        {/* 仪表中央数字显示 */}
        <div className="gauge-center">
          <div className={`gear-badge ${snap.shifting !== 'none' ? `shift-${snap.shifting}` : ''}`}>
            {!running ? 'P' : preset.kind === 'ev-jet' ? 'EV' : `M${snap.gear}`}
          </div>
          <div className="speed-num">{Math.round(snap.speedKmh)}</div>
          <div className="speed-unit">km/h</div>
          <div className="rpm-readout">
            <span>{running ? Math.round(snap.rpm) : 0}</span>
            <small>{preset.kind === 'ev-jet' ? 'EV RPM' : 'RPM'}</small>
          </div>
        </div>
      </div>

      {/* 底部实时遥测条 */}
      <div className="cluster-telemetry-bar">
        <div className="tele-cell">
          <span className="tele-label">油门负载</span>
          <div className="load-bar-track">
            <div className="load-bar-fill" style={{ width: `${Math.round(snap.load * 100)}%` }} />
          </div>
        </div>
        <div className="tele-cell center">
          <span className="tele-label">纵向 G 值</span>
          <span className="tele-value">
            {gForce >= 0 ? '+' : ''}
            {gForce.toFixed(2)} G
          </span>
        </div>
        <div className="tele-cell right">
          <span className="tele-label">0-100 计时</span>
          <span className="tele-value">
            {liveZeroTo100 !== null
              ? `${liveZeroTo100.toFixed(2)}s`
              : bestZeroTo100 !== null
                ? `${bestZeroTo100.toFixed(2)}s`
                : '--'}
          </span>
        </div>
      </div>

      <div className="shift-hint-row">
        {preset.kind === 'ev-jet' ? (
          <>
            <span>纯电单速直驱</span>
            <span>{snap.overrun ? '动能回收滑行余韵' : '无换挡连续喷气推进'}</span>
            <span>最高 {(preset.redlineRpm / 1000).toFixed(0)}k RPM</span>
          </>
        ) : (
          <>
            <span>降挡 {snap.shiftRange[0]} RPM</span>
            <span>
              {snap.overrun
                ? '收油滑行 · 回火待命'
                : snap.shifting === 'up'
                  ? '升挡断油'
                  : snap.shifting === 'down'
                    ? '降挡补油'
                    : '×1000 r/min'}
            </span>
            <span>升挡 {snap.shiftRange[1]} RPM</span>
          </>
        )}
      </div>
    </div>
  );
};
