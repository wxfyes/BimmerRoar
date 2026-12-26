import React, { useCallback, useRef } from 'react';
import { Settings } from 'lucide-react';

interface SimPedalsProps {
  throttle: number; // 0 ~ 1
  brake: number; // 0 ~ 1
  onThrottleChange: (val: number) => void;
  onBrakeChange: (val: number) => void;
  onOpenSettings: () => void;
}

/**
 * 紧凑拟物铝合金防滑双踏板（左宽矮刹车 + 右修长风琴油门）：
 * - 支持直接按住满踩，也支持在踏板上上下滑动无级精准控制 0%~100% 行程；
 * - Pointer Capture + touch-action: none，iOS / Android 单指与双指跟手零冲突；
 * - 右上角齿轮一键打开「模拟踏板设置」调节刹车 G 值与油门最大加速度 G 值。
 */
export const SimPedals: React.FC<SimPedalsProps> = React.memo(({
  throttle,
  brake,
  onThrottleChange,
  onBrakeChange,
  onOpenSettings
}) => {
  const brakeRef = useRef<HTMLDivElement | null>(null);
  const gasRef = useRef<HTMLDivElement | null>(null);
  const brakePtr = useRef<number | null>(null);
  const gasPtr = useRef<number | null>(null);

  const calcPedalDepth = useCallback((el: HTMLDivElement | null, clientY: number) => {
    if (!el) return 1;
    const rect = el.getBoundingClientRect();
    if (rect.height <= 0) return 1;
    // 越靠上越深（100% 满踩），越靠下越轻（最低给 18% 防止轻点没反应），拖到底部下沿外可压到 8%
    const fromBottom = (rect.bottom - clientY) / rect.height;
    return Math.max(0.12, Math.min(1, fromBottom));
  }, []);

  const displayPct = brake > 0.01 ? Math.round(brake * 100) : Math.round(throttle * 100);
  const isBraking = brake > 0.01;
  const isGassing = !isBraking && throttle > 0.01;

  return (
    <div className="sim-pedals-box">
      <div className="sim-pedals-head">
        <span className="sim-pedals-title">模拟踏板</span>
        <button
          type="button"
          className="sim-pedals-gear"
          onClick={onOpenSettings}
          title="模拟踏板力度设置"
          aria-label="模拟踏板设置"
        >
          <Settings size={14} />
        </button>
      </div>

      <div className="sim-pedals-stage">
        {/* 左侧：实时开度读数 + 宽矮铝合金防滑刹车踏板 */}
        <div className="pedal-col brake-col">
          <div className={`pedal-pct ${isBraking ? 'brake' : isGassing ? 'gas' : ''}`}>
            {isBraking ? `刹 ${displayPct}%` : `${displayPct}%`}
          </div>
          <div
            ref={brakeRef}
            role="slider"
            aria-label="模拟刹车踏板"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(brake * 100)}
            className={`metal-pedal metal-brake ${brake > 0.01 ? 'active' : ''}`}
            style={{ '--pedal-depth': brake } as React.CSSProperties}
            onPointerDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
              brakePtr.current = e.pointerId;
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                // 忽略
              }
              onBrakeChange(calcPedalDepth(brakeRef.current, e.clientY));
            }}
            onPointerMove={(e) => {
              if (brakePtr.current !== e.pointerId) return;
              e.preventDefault();
              e.stopPropagation();
              onBrakeChange(calcPedalDepth(brakeRef.current, e.clientY));
            }}
            onPointerUp={(e) => {
              if (brakePtr.current !== e.pointerId) return;
              brakePtr.current = null;
              try {
                e.currentTarget.releasePointerCapture(e.pointerId);
              } catch {
                // 忽略
              }
              onBrakeChange(0);
            }}
            onPointerCancel={(e) => {
              if (brakePtr.current !== e.pointerId) return;
              brakePtr.current = null;
              onBrakeChange(0);
            }}
          >
            <div className="pedal-glow brake-glow" style={{ height: `${Math.round(brake * 100)}%` }} />
            <div className="pedal-ribs brake-ribs">
              <span />
              <span />
              <span />
              <span />
              <span />
            </div>
          </div>
        </div>

        {/* 右侧：修长铝合金风琴油门踏板 */}
        <div className="pedal-col gas-col">
          <div
            ref={gasRef}
            role="slider"
            aria-label="模拟油门踏板"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(throttle * 100)}
            className={`metal-pedal metal-gas ${throttle > 0.01 ? 'active' : ''}`}
            style={{ '--pedal-depth': throttle } as React.CSSProperties}
            onPointerDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
              gasPtr.current = e.pointerId;
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                // 忽略
              }
              onThrottleChange(calcPedalDepth(gasRef.current, e.clientY));
            }}
            onPointerMove={(e) => {
              if (gasPtr.current !== e.pointerId) return;
              e.preventDefault();
              e.stopPropagation();
              onThrottleChange(calcPedalDepth(gasRef.current, e.clientY));
            }}
            onPointerUp={(e) => {
              if (gasPtr.current !== e.pointerId) return;
              gasPtr.current = null;
              try {
                e.currentTarget.releasePointerCapture(e.pointerId);
              } catch {
                // 忽略
              }
              onThrottleChange(0);
            }}
            onPointerCancel={(e) => {
              if (gasPtr.current !== e.pointerId) return;
              gasPtr.current = null;
              onThrottleChange(0);
            }}
          >
            <div className="pedal-glow gas-glow" style={{ height: `${Math.round(throttle * 100)}%` }} />
            <div className="pedal-ribs gas-ribs">
              <span />
              <span />
              <span />
              <span />
              <span />
              <span />
              <span />
              <span />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
