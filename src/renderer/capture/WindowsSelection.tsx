import { useEffect, useRef, useState, type PointerEvent } from 'react';
import type { CaptureRect, ScreenshotState } from '../../shared/capture';
import { regionPixels } from '../../shared/region-geometry';
import { CapturePixels } from './pixels';

export function WindowsSelection({ state }: { state: ScreenshotState }) {
  const drag = useRef<{ x: number; y: number; pointer: number } | null>(null);
  const [rect, setRect] = useState<CaptureRect | null>(null);
  const logical = { width: window.innerWidth, height: window.innerHeight };
  const pixels = { width: state.pixelWidth, height: state.pixelHeight };
  const crop = rect && regionPixels(rect, logical, pixels);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') void window.screenshot.action('cancel');
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);

  function selection(e: PointerEvent) {
    const start = drag.current;
    if (!start || start.pointer !== e.pointerId) return null;
    const x = Math.max(0, Math.min(e.clientX, logical.width));
    const y = Math.max(0, Math.min(e.clientY, logical.height));
    const width = Math.abs(x - start.x), height = Math.abs(y - start.y);
    if (width < 2 || height < 2) return null;
    return { x: Math.min(start.x, x), y: Math.min(start.y, y), width, height };
  }

  return (
    <section
      className="cap-selection"
      aria-label="框选截图"
      onPointerDown={e => {
        if (e.button !== 0 || drag.current) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, y: e.clientY, pointer: e.pointerId };
      }}
      onPointerMove={e => {
        if (drag.current?.pointer === e.pointerId) setRect(selection(e));
      }}
      onPointerUp={e => {
        if (drag.current?.pointer !== e.pointerId) return;
        const result = selection(e);
        drag.current = null;
        setRect(result);
        if (result) window.screenshot.selectRegion?.(state.editId, regionPixels(result, logical, pixels));
      }}
      onLostPointerCapture={() => {
        if (drag.current) { drag.current = null; setRect(null); }
      }}
      onContextMenu={e => {
        e.preventDefault();
        void window.screenshot.action('cancel');
      }}
    >
      <CapturePixels state={state} frameId={state.backdropFrame!} className="cap-background"
        onReady={() => window.screenshot.ready(state.id, state.editId)} />
      {rect && crop ? (
        <>
          <div className="cap-rect" style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }} />
          <div className="cap-size cap-selection-label" style={{ left: Math.max(8, Math.min(rect.x, logical.width - 130)), top: rect.y < 36 ? 8 : rect.y - 34 }}>
            <span className="mono">{crop.width} × {crop.height}</span>
          </div>
        </>
      ) : (
        <div className="cap-selection-shade">
          <span className="cap-size cap-selection-hint">拖动框选截图<span className="cap-source">Esc 取消</span></span>
        </div>
      )}
    </section>
  );
}
