import React, { useCallback, useRef, useState } from 'react';

interface TouchSliderProps {
  min: number;
  max: number;
  step: number;
  value: number;
  onChange: (value: number) => void;
  ariaLabel?: string;
}

function quantize(raw: number, min: number, max: number, step: number): number {
  const clamped = Math.max(min, Math.min(max, raw));
  const steps = Math.round((clamped - min) / step);
  const snapped = min + steps * step;
  // 消除浮点尾差（如 0.30000000000000004）
  const decimals = step.toString().includes('.') ? step.toString().split('.')[1].length : 0;
  return Number(Math.max(min, Math.min(max, snapped)).toFixed(decimals));
}

/**
 * 专为 iOS WKWebView / Safari & Android 触摸优化的高灵敏自定义滑块：
 * 1. 44px 超大触摸热区 + touch-action: none，彻底解决抽屉滚动抢手势、必须抠中小圆点才拖动的问题；
 * 2. Pointer Capture 全程锁死拖拽，点击轨道任意位置直接跳转，拖动跟手零延迟。
 */
export const TouchSlider: React.FC<TouchSliderProps> = ({ min, max, step, value, onChange, ariaLabel }) => {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const activePointerRef = useRef<number | null>(null);
  const [dragging, setDragging] = useState(false);

  const updateFromClientX = useCallback(
    (clientX: number) => {
      const el = trackRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const next = quantize(min + ratio * (max - min), min, max, step);
      if (next !== value) {
        onChange(next);
      }
    },
    [max, min, onChange, step, value]
  );

  const pct = max > min ? Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100)) : 0;

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={0}
      aria-label={ariaLabel}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      className={`touch-slider ${dragging ? 'dragging' : ''}`}
      onPointerDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
        activePointerRef.current = e.pointerId;
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // 忽略部分旧浏览器不支持
        }
        setDragging(true);
        updateFromClientX(e.clientX);
      }}
      onPointerMove={(e) => {
        if (activePointerRef.current !== e.pointerId) return;
        e.preventDefault();
        e.stopPropagation();
        updateFromClientX(e.clientX);
      }}
      onPointerUp={(e) => {
        if (activePointerRef.current !== e.pointerId) return;
        activePointerRef.current = null;
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          // 忽略
        }
        setDragging(false);
      }}
      onPointerCancel={(e) => {
        if (activePointerRef.current !== e.pointerId) return;
        activePointerRef.current = null;
        setDragging(false);
      }}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
          e.preventDefault();
          onChange(quantize(value + step, min, max, step));
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
          e.preventDefault();
          onChange(quantize(value - step, min, max, step));
        }
      }}
    >
      <div className="touch-slider-rail">
        <div className="touch-slider-fill" style={{ width: `${pct}%` }} />
      </div>
      <div className="touch-slider-thumb" style={{ left: `${pct}%` }} />
    </div>
  );
};
