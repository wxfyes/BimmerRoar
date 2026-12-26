import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Lock, Play } from 'lucide-react';
import type { CarGroup, CarPreset } from '../types/engine';

interface Props {
  cars: CarPreset[];
  selectedId: string;
  hasFullAccess?: boolean;
  freeCarIds?: string[];
  onSelect: (id: string) => void;
  onPreview: (car: CarPreset) => void;
}

type GroupFilter = 'all' | CarGroup;

const GROUP_TABS: { id: GroupFilter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'bmw', label: '宝马 M' },
  { id: 'euro', label: '德系性能' },
  { id: 'supercar', label: '旗舰超跑' },
  { id: 'special', label: '特色整活' }
];

export const CarCarousel: React.FC<Props> = React.memo(
  ({ cars, selectedId, hasFullAccess = true, freeCarIds, onSelect, onPreview }) => {
  const [group, setGroup] = useState<GroupFilter>('all');
  const trackRef = useRef<HTMLDivElement | null>(null);
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const dragStateRef = useRef<{ active: boolean; startX: number; startLeft: number; moved: boolean }>({
    active: false,
    startX: 0,
    startLeft: 0,
    moved: false
  });

  // 原生非被动滚轮监听：鼠标悬停车库滚轮上下滚 -> 100% 接管为丝滑横向滚动且不带动页面上下跑！
  useEffect(() => {
    const el = trackRef.current;
    if (!el) return;
    const onNativeWheel = (e: WheelEvent) => {
      const primary = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (Math.abs(primary) < 1) return;
      const canScrollLeft = el.scrollLeft > 0;
      const canScrollRight = el.scrollLeft < el.scrollWidth - el.clientWidth - 1;
      if ((primary < 0 && canScrollLeft) || (primary > 0 && canScrollRight)) {
        e.preventDefault();
        el.scrollLeft += primary * 1.65;
      }
    };
    el.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => el.removeEventListener('wheel', onNativeWheel);
  }, []);

  const visibleCars = useMemo(() => {
    if (group === 'all') return cars;
    return cars.filter((c) => c.group === group);
  }, [cars, group]);

  const counts = useMemo(() => {
    const map: Record<GroupFilter, number> = { all: cars.length, bmw: 0, euro: 0, supercar: 0, special: 0 };
    for (const c of cars) map[c.group]++;
    return map;
  }, [cars]);

  // 选中车型变化时平滑滚动到视野中央
  useEffect(() => {
    const el = cardRefs.current[selectedId];
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }
  }, [selectedId, group]);

  const stepSelection = (delta: -1 | 1) => {
    if (visibleCars.length === 0) return;
    const idx = visibleCars.findIndex((c) => c.id === selectedId);
    const base = idx >= 0 ? idx : 0;
    const nextIdx = (base + delta + visibleCars.length) % visibleCars.length;
    onSelect(visibleCars[nextIdx].id);
  };

  const handleGroupClick = (nextGroup: GroupFilter) => {
    setGroup(nextGroup);
    const list = nextGroup === 'all' ? cars : cars.filter((c) => c.group === nextGroup);
    if (list.length > 0 && !list.some((c) => c.id === selectedId)) {
      onSelect(list[0].id);
    }
  };

  const selectedIndex = visibleCars.findIndex((c) => c.id === selectedId);

  return (
    <section className="garage-section">
      <div className="garage-header">
        <div className="section-head">
          <h2>旗舰声浪车库</h2>
          <span>
            {selectedIndex >= 0 ? `${selectedIndex + 1} / ${visibleCars.length}` : `${visibleCars.length} 款`} · 左右滑动切车
          </span>
        </div>

        <div className="garage-tabs" role="tablist" aria-label="车型分组">
          {GROUP_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={group === tab.id}
              className={`garage-tab ${group === tab.id ? 'active' : ''}`}
              onClick={() => handleGroupClick(tab.id)}
            >
              {tab.label}
              <small>{counts[tab.id]}</small>
            </button>
          ))}
        </div>
      </div>

      <div className="carousel-shell">
        <button
          type="button"
          className="carousel-nav prev"
          aria-label="上一台车"
          onClick={() => stepSelection(-1)}
        >
          <ChevronLeft size={18} />
        </button>

        <div
          ref={trackRef}
          className="car-carousel-track"
          onPointerDown={(e) => {
            if (e.pointerType !== 'mouse' || e.button !== 0 || !trackRef.current) return;
            dragStateRef.current = {
              active: true,
              startX: e.clientX,
              startLeft: trackRef.current.scrollLeft,
              moved: false
            };
          }}
          onPointerMove={(e) => {
            if (!dragStateRef.current.active || !trackRef.current) return;
            const dx = e.clientX - dragStateRef.current.startX;
            if (Math.abs(dx) > 6) dragStateRef.current.moved = true;
            if (dragStateRef.current.moved) {
              trackRef.current.scrollLeft = dragStateRef.current.startLeft - dx;
            }
          }}
          onPointerUp={() => {
            dragStateRef.current.active = false;
          }}
          onPointerCancel={() => {
            dragStateRef.current.active = false;
          }}
          onPointerLeave={() => {
            dragStateRef.current.active = false;
          }}
        >
          {visibleCars.map((car) => {
            const selected = car.id === selectedId;
            const locked = !hasFullAccess && !(freeCarIds?.includes(car.id) ?? false);
            return (
              <div
                key={car.id}
                ref={(node) => {
                  cardRefs.current[car.id] = node;
                }}
                className={`car-slide-card ${selected ? 'selected' : ''} ${car.isRecorded ? 'is-recorded' : ''} ${locked ? 'is-locked' : ''}`}
                style={{ '--car-accent': car.accent } as React.CSSProperties}
                onClick={() => {
                  if (dragStateRef.current.moved) {
                    dragStateRef.current.moved = false;
                    return;
                  }
                  onSelect(car.id);
                }}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') onSelect(car.id);
                }}
              >
                <div className="car-slide-media">
                  <img
                    src={car.image}
                    alt={car.name}
                    loading="lazy"
                    decoding="async"
                    draggable={false}
                  />
                  <div className="car-slide-vignette" />
                  <div className="car-slide-top">
                    <span className={`car-badge ${car.isRecorded ? 'gold' : ''} ${locked ? 'locked' : ''}`}>
                      {locked ? (
                        <>
                          <Lock size={10} /> 尊享解锁
                        </>
                      ) : car.isRecorded ? (
                        `★ ${car.badge}`
                      ) : (
                        car.badge
                      )}
                    </span>
                    <button
                      type="button"
                      className="preview-chip"
                      onClick={(e) => {
                        e.stopPropagation();
                        onPreview(car);
                      }}
                    >
                      <Play size={11} /> {locked ? '试听 15s' : '试听'}
                    </button>
                  </div>
                  <div className="car-slide-caption">
                    <div className="car-name">{car.name}</div>
                    <div className="car-sub">{car.subtitle}</div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        <button
          type="button"
          className="carousel-nav next"
          aria-label="下一台车"
          onClick={() => stepSelection(1)}
        >
          <ChevronRight size={18} />
        </button>
      </div>
    </section>
  );
});
