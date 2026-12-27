import { useEffect, useRef } from "react";

/** Separación de la trama, en px. */
const GAP = 22;
/** Lado de cada cuadro en reposo. */
const BASE = 1.5;
/** Cuánto crece el cuadro que está justo bajo el cursor. */
const GROW = 3;
/** Hasta dónde llega el efecto alrededor del cursor. */
const RADIUS = 140;
/** `--c-purple-soft`, en RGB para poder variar la opacidad por cuadro. */
const COLOR = "179, 161, 255";

/**
 * Fondo del panel: una trama fija de cuadros pequeños (la misma del saludo del Resumen) en la que
 * los cuadros cercanos al cursor crecen y se encienden. Los halos de color de detrás no se mueven.
 * Con «reducir movimiento» la trama se dibuja una vez y no reacciona.
 */
export function DotField() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    let width = 0;
    let height = 0;
    let frame = 0;
    const target = { x: 0, y: 0, on: false };
    // `k` es la intensidad del efecto (0 = cursor fuera, 1 = encima); se suaviza al entrar y salir.
    const cur = { x: 0, y: 0, k: 0 };

    const draw = () => {
      ctx.clearRect(0, 0, width, height);

      // Trama en reposo, de una sola pasada.
      ctx.fillStyle = `rgba(${COLOR}, 0.08)`;
      ctx.beginPath();
      for (let y = GAP / 2; y < height; y += GAP) {
        for (let x = GAP / 2; x < width; x += GAP) ctx.rect(x - BASE / 2, y - BASE / 2, BASE, BASE);
      }
      ctx.fill();
      if (cur.k < 0.01) return;

      // Solo los cuadros al alcance del cursor: más grandes y más claros cuanto más cerca.
      const first = (v: number) => Math.max(GAP / 2, Math.floor((v - RADIUS) / GAP) * GAP + GAP / 2);
      for (let y = first(cur.y); y < Math.min(height, cur.y + RADIUS); y += GAP) {
        for (let x = first(cur.x); x < Math.min(width, cur.x + RADIUS); x += GAP) {
          const near = 1 - Math.hypot(x - cur.x, y - cur.y) / RADIUS;
          if (near <= 0) continue;
          const e = near * near * (3 - 2 * near) * cur.k;
          const side = BASE + GROW * e;
          ctx.fillStyle = `rgba(${COLOR}, ${0.08 + 0.3 * e})`;
          ctx.beginPath();
          if (ctx.roundRect) ctx.roundRect(x - side / 2, y - side / 2, side, side, side * 0.22);
          else ctx.rect(x - side / 2, y - side / 2, side, side);
          ctx.fill();
        }
      }
    };

    const tick = () => {
      cur.x += (target.x - cur.x) * 0.25;
      cur.y += (target.y - cur.y) * 0.25;
      cur.k += ((target.on ? 1 : 0) - cur.k) * 0.14;
      draw();
      const settled =
        Math.abs(target.x - cur.x) < 0.3 && Math.abs(target.y - cur.y) < 0.3 && Math.abs((target.on ? 1 : 0) - cur.k) < 0.01;
      frame = settled ? 0 : requestAnimationFrame(tick);
    };
    const wake = () => {
      if (!frame) frame = requestAnimationFrame(tick);
    };

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      draw();
    };
    const onMove = (e: PointerEvent) => {
      target.x = e.clientX;
      target.y = e.clientY;
      // Al entrar no se «viaja» desde la última posición: el efecto aparece donde está el cursor.
      if (cur.k < 0.01) {
        cur.x = target.x;
        cur.y = target.y;
      }
      target.on = true;
      wake();
    };
    const onLeave = () => {
      target.on = false;
      wake();
    };

    resize();
    window.addEventListener("resize", resize);
    if (!still) {
      window.addEventListener("pointermove", onMove, { passive: true });
      document.documentElement.addEventListener("pointerleave", onLeave);
      window.addEventListener("blur", onLeave);
    }
    return () => {
      window.removeEventListener("resize", resize);
      window.removeEventListener("pointermove", onMove);
      document.documentElement.removeEventListener("pointerleave", onLeave);
      window.removeEventListener("blur", onLeave);
      cancelAnimationFrame(frame);
    };
  }, []);

  return <canvas ref={ref} className="app-dotfield" aria-hidden="true" />;
}
