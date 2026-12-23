import { useCallback, useRef } from 'react';

interface Props {
  /** `x`: drags a vertical bar (resizes width); `y`: drags a horizontal bar (resizes height). */
  axis: 'x' | 'y';
  size: number;
  min: number;
  max: number;
  /** For right/bottom panels the size grows when the pointer moves left/up. */
  invert?: boolean;
  onChange: (size: number) => void;
}

export function Splitter({ axis, size, min, max, invert = false, onChange }: Props) {
  const start = useRef({ pointer: 0, size: 0 });

  const onMove = useCallback(
    (e: PointerEvent) => {
      const pointer = axis === 'x' ? e.clientX : e.clientY;
      const delta = (pointer - start.current.pointer) * (invert ? -1 : 1);
      onChange(Math.min(max, Math.max(min, start.current.size + delta)));
    },
    [axis, invert, max, min, onChange],
  );

  const onDown = (e: React.PointerEvent) => {
    e.preventDefault();
    start.current = { pointer: axis === 'x' ? e.clientX : e.clientY, size };
    const up = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('dragging');
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', up);
    document.body.classList.add('dragging');
  };

  return (
    <div
      className={`splitter splitter-${axis}`}
      role="separator"
      aria-orientation={axis === 'x' ? 'vertical' : 'horizontal'}
      onPointerDown={onDown}
    />
  );
}
