import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { CircleHelp } from "lucide-react";
import "./helptip.css";

/**
 * Signo «?» con una explicación corta. El texto sale al pasar el cursor, al llegar con el teclado
 * y al tocarlo (en pantallas táctiles no hay cursor); Escape lo esconde.
 * El globo se coloca respecto al ancestro con `position: relative` más cercano.
 */
export function HelpTip({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  const ref = useRef<HTMLSpanElement>(null);
  // Fijado con un toque o un clic: sigue visible aunque el cursor se vaya.
  const [pinned, setPinned] = useState(false);
  // Escondido con Escape: no vuelve a salir hasta que el cursor o el foco se van y regresan.
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    if (!pinned) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setPinned(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [pinned]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || dismissed) return;
    // El primer Escape esconde la explicación; no cierra la ventana que la contiene.
    e.stopPropagation();
    setPinned(false);
    setDismissed(true);
  };

  return (
    <span
      ref={ref}
      className={`kb-helptip${pinned ? " is-pinned" : ""}${dismissed ? " is-dismissed" : ""}`}
      onMouseLeave={() => setDismissed(false)}
    >
      <button
        type="button"
        className="kb-helptip__btn"
        aria-label={label}
        aria-describedby={id}
        aria-expanded={pinned}
        onClick={() => {
          setDismissed(false);
          setPinned((v) => !v);
        }}
        onBlur={() => {
          setPinned(false);
          setDismissed(false);
        }}
        onKeyDown={onKeyDown}
        data-kb-event="ayuda: abrir explicación"
      >
        <CircleHelp size={16} aria-hidden="true" />
      </button>
      <span role="tooltip" id={id} className="kb-helptip__bubble">
        {children}
      </span>
    </span>
  );
}
