import React from 'react';

export function pt(cx: number, cy: number, r: number, clockDeg: number) {
  // clockDeg: 0° = 正上方 12 点钟，顺时针为正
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

/** 百万级超跑 OLED 流光座舱共用 defs（金属渐变、流光霓虹滤镜、放射光栅、透视网格） */
export const SharedClusterDefs: React.FC<{ accent?: string }> = ({ accent = '#f59e0b' }) => (
  <defs>
    <linearGradient id="chromeRing" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stopColor="#e2e8f0" />
      <stop offset="30%" stopColor="#475569" />
      <stop offset="55%" stopColor="#ffffff" />
      <stop offset="80%" stopColor="#1e293b" />
      <stop offset="100%" stopColor="#94a3b8" />
    </linearGradient>
    <linearGradient id="crimsonRing" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stopColor="#fb7185" />
      <stop offset="32%" stopColor="#4c0519" />
      <stop offset="55%" stopColor="#fda4af" />
      <stop offset="82%" stopColor="#26050d" />
      <stop offset="100%" stopColor="#e11d48" />
    </linearGradient>
    <linearGradient id="goldRing" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stopColor="#fde047" />
      <stop offset="30%" stopColor="#713f12" />
      <stop offset="55%" stopColor="#fef08a" />
      <stop offset="82%" stopColor="#422006" />
      <stop offset="100%" stopColor="#ca8a04" />
    </linearGradient>
    <radialGradient id="deepBarrel" cx="50%" cy="46%" r="58%">
      <stop offset="0%" stopColor="#1b2230" />
      <stop offset="58%" stopColor="#090d14" />
      <stop offset="92%" stopColor="#04060a" />
      <stop offset="100%" stopColor="#020305" />
    </radialGradient>
    <radialGradient id="redBarrel" cx="50%" cy="46%" r="58%">
      <stop offset="0%" stopColor="#2d0c14" />
      <stop offset="58%" stopColor="#0e0508" />
      <stop offset="94%" stopColor="#050203" />
      <stop offset="100%" stopColor="#020102" />
    </radialGradient>
    <radialGradient id="porscheYellowFace" cx="50%" cy="44%" r="58%">
      <stop offset="0%" stopColor="#2e2712" />
      <stop offset="58%" stopColor="#12100a" />
      <stop offset="92%" stopColor="#070708" />
      <stop offset="100%" stopColor="#040405" />
    </radialGradient>
    <linearGradient id="pedestalMetal" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stopColor="rgba(203,213,225,0.04)" />
      <stop offset="38%" stopColor="rgba(148,163,184,0.22)" />
      <stop offset="78%" stopColor="rgba(226,232,240,0.52)" />
      <stop offset="100%" stopColor="rgba(248,250,252,0.72)" />
    </linearGradient>
    <linearGradient id="glassGlare" x1="15%" y1="0%" x2="75%" y2="100%">
      <stop offset="0%" stopColor="rgba(255,255,255,0.11)" />
      <stop offset="35%" stopColor="rgba(255,255,255,0.02)" />
      <stop offset="100%" stopColor="rgba(255,255,255,0)" />
    </linearGradient>
    <linearGradient id="oledScreenBg" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stopColor="#030508" />
      <stop offset="55%" stopColor="#070b12" />
      <stop offset="100%" stopColor="#0b1019" />
    </linearGradient>
    <linearGradient id="ambientArcGrad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stopColor={accent} stopOpacity="0.2" />
      <stop offset="18%" stopColor={accent} stopOpacity="0.95" />
      <stop offset="50%" stopColor="#ffffff" stopOpacity="0.92" />
      <stop offset="82%" stopColor={accent} stopOpacity="0.95" />
      <stop offset="100%" stopColor={accent} stopOpacity="0.2" />
    </linearGradient>
    <radialGradient id="ambientFloorGlow" cx="50%" cy="100%" r="58%">
      <stop offset="0%" stopColor={accent} stopOpacity="0.26" />
      <stop offset="55%" stopColor={accent} stopOpacity="0.06" />
      <stop offset="100%" stopColor={accent} stopOpacity="0" />
    </radialGradient>
    <pattern id="carbonPattern" width="8" height="8" patternUnits="userSpaceOnUse">
      <rect width="8" height="8" fill="#090c11" />
      <rect width="4" height="4" fill="#121721" />
      <rect x="4" y="4" width="4" height="4" fill="#121721" />
    </pattern>
  </defs>
);

/** 3D 透视数字座舱微网格 + 底部流光氛围灯弧形轮廓 + 底部发光品牌铭牌 + P R N D 档位灯 */
export const AmbientCockpitShell: React.FC<{
  accent: string;
  brandMark: string;
  modeText?: string;
  running: boolean;
  gear: number;
  isReverse?: boolean;
  showCenterNotch?: boolean;
}> = ({ accent, brandMark, modeText = 'SPORT', running, gear, showCenterNotch = true }) => {
  const nowStr = new Date().toTimeString().slice(0, 5);
  return (
    <g>
      {/* 纯黑曜石玻璃底板 */}
      <rect x="4" y="4" width="1192" height="432" rx="24" fill="url(#oledScreenBg)" />
      {/* 底部柔和氛围灯漫射光晕 */}
      <rect x="4" y="210" width="1192" height="226" rx="24" fill="url(#ambientFloorGlow)" />

      {/* 左右 3D 透视精密微网格（营造百万超跑 OLED 全液晶纵深感） */}
      <g stroke="rgba(148,163,184,0.09)" strokeWidth="1">
        {[175, 205, 238, 274, 314, 356].map((y, idx) => (
          <path key={`hl-${idx}`} d={`M 26 ${y + 22} Q 220 ${y - 6} 415 ${y + 10}`} fill="none" />
        ))}
        {[175, 205, 238, 274, 314, 356].map((y, idx) => (
          <path key={`hr-${idx}`} d={`M 1174 ${y + 22} Q 980 ${y - 6} 785 ${y + 10}`} fill="none" />
        ))}
        {[70, 130, 195, 265, 335].map((x, idx) => (
          <line key={`vl-${idx}`} x1={x} y1="168" x2={x - 32} y2="372" opacity="0.7" />
        ))}
        {[865, 935, 1005, 1070, 1130].map((x, idx) => (
          <line key={`vr-${idx}`} x1={x} y1="168" x2={x + 32} y2="372" opacity="0.7" />
        ))}
      </g>

      {/* 顶部左上角驾驶模式 & 右上角时钟 */}
      <text x="58" y="44" fill="#e2e8f0" fontSize="18" fontWeight="800" fontStyle="italic" letterSpacing="2">
        {modeText}
      </text>
      <text x="1142" y="44" textAnchor="end" fill="#cbd5e1" fontSize="17" fontWeight="700" letterSpacing="1">
        {nowStr}
      </text>

      {/* 底部标志性流光氛围灯弧形轮廓（带柔和霓虹光晕） */}
      {showCenterNotch ? (
        <g>
          <path
            d="M 14 282 L 14 344 Q 14 378 52 378 L 288 378 Q 332 378 358 398 Q 374 410 412 410 L 788 410 Q 826 410 842 398 Q 868 378 912 378 L 1148 378 Q 1186 378 1186 344 L 1186 282"
            fill="none"
            stroke={accent}
            strokeWidth="10"
            opacity="0.14"
          />
          <path
            d="M 14 282 L 14 344 Q 14 378 52 378 L 288 378 Q 332 378 358 398 Q 374 410 412 410 L 788 410 Q 826 410 842 398 Q 868 378 912 378 L 1148 378 Q 1186 378 1186 344 L 1186 282"
            fill="none"
            stroke={accent}
            strokeWidth="5"
            opacity="0.34"
          />
          <path
            d="M 14 282 L 14 344 Q 14 378 52 378 L 288 378 Q 332 378 358 398 Q 374 410 412 410 L 788 410 Q 826 410 842 398 Q 868 378 912 378 L 1148 378 Q 1186 378 1186 344 L 1186 282"
            fill="none"
            stroke="url(#ambientArcGrad)"
            strokeWidth="2.4"
          />
          {/* 中央底部金属黑底铭牌托盘 */}
          <path
            d="M 412 374 L 788 374 L 762 416 L 438 416 Z"
            fill="#070a10"
            stroke="rgba(255,255,255,0.1)"
            strokeWidth="1.2"
          />
          <text
            x="600"
            y="404"
            textAnchor="middle"
            fill="#f1f5f9"
            fontSize="24"
            fontWeight="900"
            fontStyle="italic"
            letterSpacing="4"
          >
            {brandMark}
          </text>
        </g>
      ) : (
        <g>
          <path
            d="M 14 290 L 14 392 Q 14 422 50 422 L 1150 422 Q 1186 422 1186 392 L 1186 290"
            fill="none"
            stroke={accent}
            strokeWidth="10"
            opacity="0.14"
          />
          <path
            d="M 14 290 L 14 392 Q 14 422 50 422 L 1150 422 Q 1186 422 1186 392 L 1186 290"
            fill="none"
            stroke={accent}
            strokeWidth="5"
            opacity="0.32"
          />
          <path
            d="M 14 290 L 14 392 Q 14 422 50 422 L 1150 422 Q 1186 422 1186 392 L 1186 290"
            fill="none"
            stroke="url(#ambientArcGrad)"
            strokeWidth="2.4"
          />
        </g>
      )}

      {/* 右下角 P R N D / M 挡位指示灯 */}
      <g transform="translate(888 394)">
        {['P', 'R', 'N', 'D'].map((gChar, i) => {
          const isActive = (!running && gChar === 'P') || (running && gChar === 'D');
          return (
            <g key={gChar} transform={`translate(${i * 34} 0)`}>
              {isActive && (
                <rect x="-12" y="-15" width="24" height="24" rx="5" fill="none" stroke={accent} strokeWidth="2" />
              )}
              <text
                x="0"
                y="4"
                textAnchor="middle"
                fill={isActive ? '#ffffff' : '#64748b'}
                fontSize="17"
                fontWeight="800"
              >
                {gChar}
              </text>
            </g>
          );
        })}
        {running && (
          <text x="150" y="4" fill={accent} fontSize="16" fontWeight="900" fontStyle="italic">
            M{gear}
          </text>
        )}
      </g>
    </g>
  );
};

/** 超跑放射微光栅射线底纹（复刻 AMG / 保时捷原厂全液晶主表中心的细腻金属拉丝放射感） */
export const SunburstRays: React.FC<{ cx: number; cy: number; r: number; count?: number }> = ({
  cx,
  cy,
  r,
  count = 64
}) => (
  <g opacity="0.16" stroke="#cbd5e1" strokeWidth="1">
    {Array.from({ length: count }, (_, i) => {
      const deg = (i / count) * 360;
      const p1 = pt(cx, cy, r * 0.24, deg);
      const p2 = pt(cx, cy, r * 0.94, deg);
      return <line key={i} x1={p1.x} y1={p1.y} x2={p2.x} y2={p2.y} />;
    })}
  </g>
);

/** 右侧精密分段 LED 进度格条（SIM LOAD / BRAKE / RPM / BOOST） */
export const SegmentedLedBar: React.FC<{
  x: number;
  y: number;
  width?: number;
  label: string;
  valueText: string;
  ratio: number; // 0~1
  accent: string;
  segments?: number;
  dangerFrom?: number;
}> = ({ x, y, width = 276, label, valueText, ratio, accent, segments = 32, dangerFrom = 0.82 }) => {
  const clamped = Math.max(0, Math.min(1, ratio));
  const litCount = Math.round(clamped * segments);
  const gap = 2.6;
  const segW = (width - gap * (segments - 1)) / segments;
  return (
    <g>
      <text x={x} y={y} fill="#cbd5e1" fontSize="14" fontWeight="800" fontStyle="italic" letterSpacing="1.2">
        {label}
      </text>
      <text x={x + width} y={y} textAnchor="end" fill="#f8fafc" fontSize="15" fontWeight="800">
        {valueText}
      </text>
      <rect x={x} y={y + 8} width={width} height="13" rx="3" fill="rgba(255,255,255,0.05)" />
      {Array.from({ length: segments }, (_, i) => {
        const frac = i / segments;
        const isLit = i < litCount;
        const fill = !isLit ? 'rgba(148,163,184,0.22)' : frac >= dangerFrom ? '#ff2a3c' : accent;
        return (
          <rect
            key={i}
            x={x + i * (segW + gap)}
            y={y + 9.5}
            width={Math.max(2, segW)}
            height="10"
            rx="1.2"
            fill={fill}
          />
        );
      })}
    </g>
  );
};

/** 左侧极简赛用遥测信息行（模仿 AMG / 超跑 OLED 左侧行车遥测） */
export const TelemetryRows: React.FC<{
  x: number;
  y: number;
  width?: number;
  title: string;
  rows: [string, string][];
  accent: string;
}> = ({ x, y, width = 264, title, rows, accent }) => (
  <g>
    <text x={x} y={y} fill="#f1f5f9" fontSize="17" fontWeight="800" fontStyle="italic" letterSpacing="2">
      {title}
    </text>
    {rows.map(([k, v], i) => {
      const ry = y + 48 + i * 44;
      return (
        <g key={k}>
          <line x1={x} y1={ry - 24} x2={x + width} y2={ry - 24} stroke="rgba(148,163,184,0.16)" strokeWidth="1" />
          <text x={x} y={ry} fill="#94a3b8" fontSize="14" fontWeight="700" fontStyle="italic" letterSpacing="1">
            {k}
          </text>
          <text x={x + width} y={ry} textAnchor="end" fill={i === 0 ? accent : '#f8fafc'} fontSize="16" fontWeight="800" fontStyle="italic">
            {v}
          </text>
        </g>
      );
    })}
  </g>
);

/** 多层立体金属炮筒表壳（新增可选流光氛围外环 + 放射微光栅底纹） */
export const MetallicBezel: React.FC<{
  cx: number;
  cy: number;
  r: number;
  ringFill?: string;
  faceFill?: string;
  carbon?: boolean;
  glowColor?: string;
  sunburst?: boolean;
}> = ({
  cx,
  cy,
  r,
  ringFill = 'url(#chromeRing)',
  faceFill = 'url(#deepBarrel)',
  carbon = false,
  glowColor,
  sunburst = true
}) => (
  <g>
    {glowColor && (
      <>
        <circle cx={cx} cy={cy} r={r + 11} fill="none" stroke={glowColor} strokeWidth="9" opacity="0.16" />
        <circle cx={cx} cy={cy} r={r + 8} fill="none" stroke={glowColor} strokeWidth="5" opacity="0.42" />
      </>
    )}
    <circle cx={cx} cy={cy} r={r + 10} fill="#04060a" />
    <circle cx={cx} cy={cy} r={r + 7} fill="none" stroke={glowColor || ringFill} strokeWidth="3.5" />
    <circle cx={cx} cy={cy} r={r + 3} fill="none" stroke="rgba(255,255,255,0.28)" strokeWidth="1.5" />
    <circle cx={cx} cy={cy} r={r} fill={faceFill} />
    {carbon && <circle cx={cx} cy={cy} r={r - 2} fill="url(#carbonPattern)" opacity="0.52" />}
    {sunburst && <SunburstRays cx={cx} cy={cy} r={r} />}
    <circle cx={cx} cy={cy} r={r * 0.7} fill="none" stroke="rgba(255,255,255,0.04)" strokeWidth="1.2" />
    <path
      d={`M ${cx - r * 0.84} ${cy - r * 0.24} A ${r * 0.88} ${r * 0.88} 0 0 1 ${cx + r * 0.84} ${cy - r * 0.24} Q ${cx} ${cy - r * 0.48} ${cx - r * 0.84} ${cy - r * 0.24} Z`}
      fill="url(#glassGlare)"
    />
  </g>
);

/** 高精密刻度与数字生成器 */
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
  numberColor = '#f1f5f9',
  redColor = '#ff2a3c',
  fontSize = 22,
  labelOffset = 40,
  italic = true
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

    const pOut = pt(cx, cy, r - 5, deg);
    const len = isMajor ? 20 : isMid ? 13 : 8;
    const pIn = pt(cx, cy, r - 5 - len, deg);

    items.push(
      <line
        key={`t-${i}`}
        x1={pOut.x}
        y1={pOut.y}
        x2={pIn.x}
        y2={pIn.y}
        stroke={isRed ? redColor : isMajor ? '#ffffff' : isMid ? 'rgba(226,232,240,0.72)' : 'rgba(148,163,184,0.42)'}
        strokeWidth={isMajor ? 3.2 : isMid ? 2 : 1.3}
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

/** 炫酷超跑背光刀锋指针（支持无中心帽直插大表或带金属轴帽） */
export const RealNeedle: React.FC<{
  cx: number;
  cy: number;
  length: number;
  tail?: number;
  angleDeg: number;
  color?: string;
  lit?: boolean;
  hideHub?: boolean;
}> = ({ cx, cy, length, tail = 28, angleDeg, color = '#ff3b30', lit = true, hideHub = false }) => (
  <g transform={`rotate(${angleDeg.toFixed(1)} ${cx} ${cy})`} opacity={lit ? 1 : 0.35}>
    <polygon
      points={`${cx - 5.2},${cy + tail} ${cx + 5.2},${cy + tail} ${cx + 1.8},${cy - length} ${cx - 1.8},${cy - length}`}
      fill="rgba(0,0,0,0.72)"
      transform="translate(3 4)"
    />
    {lit && (
      <polygon
        points={`${cx - 6.8},${cy + tail} ${cx + 6.8},${cy + tail} ${cx + 3.2},${cy - length} ${cx - 3.2},${cy - length}`}
        fill={color}
        opacity="0.28"
      />
    )}
    <polygon
      points={`${cx - 4.8},${cy + tail} ${cx + 4.8},${cy + tail} ${cx + 1.5},${cy - length} ${cx - 1.5},${cy - length}`}
      fill={color}
    />
    <line
      x1={cx}
      y1={cy + tail * 0.35}
      x2={cx}
      y2={cy - length + 4}
      stroke="rgba(255,255,255,0.8)"
      strokeWidth="1.4"
      strokeLinecap="round"
    />
    {!hideHub && (
      <>
        <circle cx={cx} cy={cy} r="17" fill="#090c12" stroke="url(#chromeRing)" strokeWidth="3.2" />
        <circle cx={cx} cy={cy} r="7" fill="#1f2937" stroke="rgba(255,255,255,0.28)" strokeWidth="1" />
      </>
    )}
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
