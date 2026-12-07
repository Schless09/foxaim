"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

/**
 * A panel width the person can drag, remembered in this browser (localStorage).
 * The default is used on the server and for the first paint, then the saved width applies.
 */
export function useResizableWidth(key: string, { initial, min, max }: { initial: number; min: number; max: number }) {
  const [width, setWidth] = useState(initial);
  const [dragging, setDragging] = useState(false);
  const clamp = useCallback((w: number) => Math.round(Math.min(max, Math.max(min, w))), [min, max]);

  useEffect(() => {
    const saved = Number(window.localStorage.getItem(`fa_w_${key}`));
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read once after mount, so server and client render the same first
    if (saved) setWidth(clamp(saved));
  }, [key, clamp]);

  const set = useCallback(
    (w: number, persist: boolean) => {
      const next = clamp(w);
      setWidth(next);
      if (persist) window.localStorage.setItem(`fa_w_${key}`, String(next));
    },
    [key, clamp],
  );
  const reset = useCallback(() => {
    window.localStorage.removeItem(`fa_w_${key}`);
    setWidth(initial);
  }, [key, initial]);

  return { width, dragging, setDragging, set, reset };
}

/**
 * A thin drag strip on a panel's edge. `side` is the edge it sits on: dragging a "right"
 * handle to the right grows the panel, dragging a "left" handle to the left grows it.
 */
export function ResizeHandle({
  side,
  resize,
  label,
  className,
}: {
  side: "left" | "right";
  resize: ReturnType<typeof useResizableWidth>;
  label: string;
  className?: string;
}) {
  const start = useRef<{ x: number; w: number } | null>(null);
  const last = useRef(resize.width);
  const dir = side === "right" ? 1 : -1;

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={resize.width}
      tabIndex={0}
      title="Drag to resize · double-click to reset"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        start.current = { x: e.clientX, w: resize.width };
        last.current = resize.width;
        resize.setDragging(true);
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";
      }}
      onPointerMove={(e) => {
        if (!start.current) return;
        last.current = start.current.w + dir * (e.clientX - start.current.x);
        resize.set(last.current, false);
      }}
      onPointerUp={(e) => {
        if (!start.current) return;
        e.currentTarget.releasePointerCapture(e.pointerId);
        start.current = null;
        resize.set(last.current, true);
        resize.setDragging(false);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      }}
      onDoubleClick={resize.reset}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 48 : 16;
        if (e.key === "ArrowLeft") resize.set(resize.width - dir * step, true);
        else if (e.key === "ArrowRight") resize.set(resize.width + dir * step, true);
        else return;
        e.preventDefault();
      }}
      className={cn(
        "group absolute inset-y-0 z-20 w-2 cursor-col-resize touch-none outline-none",
        side === "right" ? "-right-1" : "-left-1",
        className,
      )}
    >
      <span
        className={cn(
          "absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 bg-transparent transition-colors group-hover:bg-brand/50 group-focus-visible:bg-brand",
          resize.dragging && "bg-brand",
        )}
      />
    </div>
  );
}
