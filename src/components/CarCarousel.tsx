import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Play } from 'lucide-react';
import type { CarGroup, CarPreset } from '../types/engine';

interface Props {
  cars: CarPreset[];
  selectedId: string;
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

export const CarCarousel: React.FC<Props> = React.memo(({ cars, selectedId, onSelect, onPreview }) => {
  const [group, setGroup] = useState<GroupFilter>('all');
  const trackRef = useRef<HTMLDivElement | null>(null);
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});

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
          onWheel={(e) => {
            if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && trackRef.current) {
              trackRef.current.scrollLeft += e.deltaY * 1.1;
            }
          }}
        >
          {visibleCars.map((car) => {
            const selected = car.id === selectedId;
            return (
              <div
                key={car.id}
                ref={(node) => {
                  cardRefs.current[car.id] = node;
                }}
                className={`car-slide-card ${selected ? 'selected' : ''} ${car.isRecorded ? 'is-recorded' : ''}`}
                style={{ '--car-accent': car.accent } as React.CSSProperties}
                onClick={() => onSelect(car.id)}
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
                    <span className={`car-badge ${car.isRecorded ? 'gold' : ''}`}>
                      {car.isRecorded ? `★ ${car.badge}` : car.badge}
                    </span>
                    <button
                      type="button"
                      className="preview-chip"
                      onClick={(e) => {
                        e.stopPropagation();
                        onPreview(car);
                      }}
                    >
                      <Play size={11} /> 试听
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
