import React from 'react';

export function pt(cx: number, cy: number, r: number, clockDeg: number) {
  // clockDeg: 0° = 正上方 12 点钟，顺时针为正，符合汽车仪表盘标准角度定义
  const rad = (clockDeg * Math.PI) / 180;
  return {
    x: cx + r * Math.sin(rad),
    y: cy - r * Math.cos(rad)
  };
}

export function arcPath(cx: number, cy: number, r: number, startClockDeg: number, endClockDeg: number) {
  const s = pt(cx, cy, r, startClockDeg);
  const e = pt(cx, cy, r, endClockDeg);
  const large = Math.abs(endClockDeg - startClockDeg) > 180 ? 1 : 0;
  const sweep = endClockDeg >= startClockDeg ? 1 : 0;
  return `M ${s.x.toFixed(1)} ${s.y.toFixed(1)} A ${r} ${r} 0 ${large} ${sweep} ${e.x.toFixed(1)} ${e.y.toFixed(1)}`;
}

/** 共用高级金属/碳纤维渐变与发光滤镜 defs */
export const SharedClusterDefs: React.FC = () => (
  <defs>
    <linearGradient id="chromeRing" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stopColor="#94a3b8" />
      <stop offset="28%" stopColor="#334155" />
      <stop offset="52%" stopColor="#e2e8f0" />
      <stop offset="78%" stopColor="#1e293b" />
      <stop offset="100%" stopColor="#64748b" />
    </linearGradient>
    <linearGradient id="crimsonRing" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stopColor="#f43f5e" />
      <stop offset="32%" stopColor="#4c0519" />
      <stop offset="55%" stopColor="#fb7185" />
      <stop offset="82%" stopColor="#26050d" />
      <stop offset="100%" stopColor="#be123c" />
    </linearGradient>
    <linearGradient id="goldRing" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stopColor="#fde047" />
      <stop offset="30%" stopColor="#713f12" />
      <stop offset="55%" stopColor="#fef08a" />
      <stop offset="82%" stopColor="#422006" />
      <stop offset="100%" stopColor="#ca8a04" />
    </linearGradient>
    <radialGradient id="deepBarrel" cx="50%" cy="42%" r="58%">
      <stop offset="0%" stopColor="#1c2331" />
      <stop offset="68%" stopColor="#0d1119" />
      <stop offset="92%" stopColor="#07090e" />
      <stop offset="100%" stopColor="#040508" />
    </radialGradient>
    <radialGradient id="redBarrel" cx="50%" cy="42%" r="58%">
      <stop offset="0%" stopColor="#2a0d14" />
      <stop offset="62%" stopColor="#12070a" />
      <stop offset="94%" stopColor="#080305" />
      <stop offset="100%" stopColor="#040203" />
    </radialGradient>
    <radialGradient id="porscheYellowFace" cx="50%" cy="40%" r="58%">
      <stop offset="0%" stopColor="#2e2a17" />
      <stop offset="58%" stopColor="#16150f" />
      <stop offset="92%" stopColor="#0b0b0d" />
      <stop offset="100%" stopColor="#060608" />
    </radialGradient>
    <linearGradient id="glassGlare" x1="15%" y1="0%" x2="75%" y2="100%">
      <stop offset="0%" stopColor="rgba(255,255,255,0.12)" />
      <stop offset="36%" stopColor="rgba(255,255,255,0.02)" />
      <stop offset="100%" stopColor="rgba(255,255,255,0)" />
    </linearGradient>
    <pattern id="carbonPattern" width="8" height="8" patternUnits="userSpaceOnUse">
      <rect width="8" height="8" fill="#0d1016" />
      <rect width="4" height="4" fill="#141923" />
      <rect x="4" y="4" width="4" height="4" fill="#141923" />
      <rect x="0" y="4" width="4" height="2" fill="#0a0c11" />
      <rect x="4" y="0" width="4" height="2" fill="#0a0c11" />
    </pattern>
    <filter id="needleGlow" x="-30%" y="-30%" width="160%" height="160%">
      <feDropShadow dx="0" dy="0" stdDeviation="3.5" floodColor="#ff3b30" floodOpacity="0.72" />
    </filter>
    <filter id="cyanGlow" x="-30%" y="-30%" width="160%" height="160%">
      <feDropShadow dx="0" dy="0" stdDeviation="4" floodColor="#00c2ff" floodOpacity="0.65" />
    </filter>
  </defs>
);

/** 多层立体金属炮筒表壳（外圈倒角 + 深凹槽 + 玻璃反光罩） */
export const MetallicBezel: React.FC<{
  cx: number;
  cy: number;
  r: number;
  ringFill?: string;
  faceFill?: string;
  carbon?: boolean;
}> = ({ cx, cy, r, ringFill = 'url(#chromeRing)', faceFill = 'url(#deepBarrel)', carbon = false }) => (
  <g>
    <circle cx={cx} cy={cy} r={r + 12} fill="#05070b" />
    <circle cx={cx} cy={cy} r={r + 9} fill="none" stroke={ringFill} strokeWidth="7" />
    <circle cx={cx} cy={cy} r={r + 4} fill="none" stroke="#05070b" strokeWidth="4" />
    <circle cx={cx} cy={cy} r={r} fill={faceFill} />
    {carbon && <circle cx={cx} cy={cy} r={r - 3} fill="url(#carbonPattern)" opacity="0.58" />}
    {/* 同心微拉丝底纹 */}
    <circle cx={cx} cy={cy} r={r * 0.72} fill="none" stroke="rgba(255,255,255,0.035)" strokeWidth="1.5" />
    <circle cx={cx} cy={cy} r={r * 0.45} fill="none" stroke="rgba(255,255,255,0.03)" strokeWidth="1" />
    {/* 顶部玻璃漫反射高光 */}
    <path
      d={`M ${cx - r * 0.82} ${cy - r * 0.25} A ${r * 0.88} ${r * 0.88} 0 0 1 ${cx + r * 0.82} ${cy - r * 0.25} Q ${cx} ${cy - r * 0.46} ${cx - r * 0.82} ${cy - r * 0.25} Z`}
      fill="url(#glassGlare)"
    />
  </g>
);

/** 高精密刻度与数字生成器（主刻度、半刻度、细刻度 + 红区 + 高清抗锯齿数字） */
export const DialTicks: React.FC<{
  cx: number;
  cy: number;
  r: number;
  startDeg: number;
  sweepDeg: number;
  labels: (string | number)[];
  subdivisions?: number;
  redFromIndex?: number;
  numberColor?: string;
  redColor?: string;
  fontSize?: number;
  labelOffset?: number;
  italic?: boolean;
}> = ({
  cx,
  cy,
  r,
  startDeg,
  sweepDeg,
  labels,
  subdivisions = 4,
  redFromIndex = 999,
  numberColor = '#e6edf7',
  redColor = '#ff2a3c',
  fontSize = 21,
  labelOffset = 38,
  italic = false
}) => {
  const majorCount = labels.length - 1;
  const total = majorCount * subdivisions;
  const items: React.ReactNode[] = [];

  for (let i = 0; i <= total; i++) {
    const frac = i / total;
    const deg = startDeg + sweepDeg * frac;
    const isMajor = i % subdivisions === 0;
    const isMid = !isMajor && subdivisions >= 4 && i % (subdivisions / 2) === 0;
    const majorIdx = i / subdivisions;
    const isRed = majorIdx >= redFromIndex;

    const pOut = pt(cx, cy, r - 6, deg);
    const len = isMajor ? 18 : isMid ? 12 : 7;
    const pIn = pt(cx, cy, r - 6 - len, deg);

    items.push(
      <line
        key={`t-${i}`}
        x1={pOut.x}
        y1={pOut.y}
        x2={pIn.x}
        y2={pIn.y}
        stroke={isRed ? redColor : isMajor ? '#f8fafc' : isMid ? 'rgba(226,232,240,0.65)' : 'rgba(148,163,184,0.38)'}
        strokeWidth={isMajor ? 3 : isMid ? 2 : 1.3}
        strokeLinecap="round"
      />
    );

    if (isMajor) {
      const lp = pt(cx, cy, r - labelOffset, deg);
      items.push(
        <text
          key={`l-${i}`}
          x={lp.x}
          y={lp.y + fontSize * 0.36}
          textAnchor="middle"
          fill={isRed ? redColor : numberColor}
          fontSize={fontSize}
          fontWeight="800"
          fontStyle={italic ? 'italic' : 'normal'}
          fontFamily="ui-sans-serif, system-ui, -apple-system, sans-serif"
        >
          {labels[Math.round(majorIdx)]}
        </text>
      );
    }
  }
  return <g>{items}</g>;
};

/** 真实带尾端配重、金属中心帽与背光发光体的汽车指针 */
export const RealNeedle: React.FC<{
  cx: number;
  cy: number;
  length: number;
  tail?: number;
  angleDeg: number;
  color?: string;
  lit?: boolean;
}> = ({ cx, cy, length, tail = 28, angleDeg, color = '#ff3b30', lit = true }) => (
  <g transform={`rotate(${angleDeg.toFixed(1)} ${cx} ${cy})`} opacity={lit ? 1 : 0.35}>
    {/* 实体投影 */}
    <polygon
      points={`${cx - 5},${cy + tail} ${cx + 5},${cy + tail} ${cx + 1.8},${cy - length} ${cx - 1.8},${cy - length}`}
      fill="rgba(0,0,0,0.65)"
      transform="translate(3 4)"
    />
    {/* 发光导光主针 */}
    <polygon
      points={`${cx - 4.8},${cy + tail} ${cx + 4.8},${cy + tail} ${cx + 1.4},${cy - length} ${cx - 1.4},${cy - length}`}
      fill={color}
      filter={lit ? 'url(#needleGlow)' : undefined}
    />
    {/* 中央高亮导光芯 */}
    <line
      x1={cx}
      y1={cy + tail * 0.4}
      x2={cx}
      y2={cy - length + 4}
      stroke="rgba(255,255,255,0.65)"
      strokeWidth="1.2"
      strokeLinecap="round"
    />
    {/* 金属拉丝中心帽 */}
    <circle cx={cx} cy={cy} r="17" fill="#0b0e14" stroke="url(#chromeRing)" strokeWidth="3.5" />
    <circle cx={cx} cy={cy} r="7" fill="#1f2937" stroke="rgba(255,255,255,0.22)" strokeWidth="1" />
  </g>
);

/** 迷你实时 G 值靶盘 */
export const GForceRadar: React.FC<{
  cx: number;
  cy: number;
  r: number;
  longG: number;
  accent?: string;
}> = ({ cx, cy, r, longG, accent = '#38bdf8' }) => {
  const clamped = Math.max(-1.2, Math.min(1.2, longG));
  const dotY = cy - (clamped / 1.2) * (r - 6);
  return (
    <g>
      <circle cx={cx} cy={cy} r={r} fill="rgba(5,9,16,0.85)" stroke="rgba(255,255,255,0.16)" strokeWidth="1.5" />
      <circle cx={cx} cy={cy} r={r * 0.66} fill="none" stroke="rgba(255,255,255,0.09)" strokeWidth="1" />
      <circle cx={cx} cy={cy} r={r * 0.33} fill="none" stroke="rgba(255,255,255,0.09)" strokeWidth="1" />
      <line x1={cx - r} y1={cy} x2={cx + r} y2={cy} stroke="rgba(255,255,255,0.12)" strokeWidth="1" />
      <line x1={cx} y1={cy - r} x2={cx} y2={cy + r} stroke="rgba(255,255,255,0.12)" strokeWidth="1" />
      <line x1={cx} y1={cy} x2={cx} y2={dotY} stroke={accent} strokeWidth="2.5" opacity="0.7" />
      <circle cx={cx} cy={dotY} r="5.5" fill={clamped < -0.15 ? '#ff3b30' : accent} stroke="#ffffff" strokeWidth="1.5" />
    </g>
  );
};
