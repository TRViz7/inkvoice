import { Check, ChevronDown } from "lucide-react";
import { type CSSProperties, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export function MenuButton({
  label,
  icon,
  options,
  onSelect,
  className = "",
  disabled = false,
  selectedValue,
  menuLabel,
  footerActions
}: {
  label: string;
  icon?: ReactNode;
  options: Array<{ value: string; label: string; icon?: ReactNode; rightLabel?: ReactNode }>;
  onSelect: (value: string) => void;
  className?: string;
  disabled?: boolean;
  selectedValue?: string;
  menuLabel?: string;
  footerActions?: Array<{ label: string; icon?: ReactNode; danger?: boolean; onClick: () => void }>;
}) {
  const [open, setOpen] = useState(false);
  const [portalStyle, setPortalStyle] = useState<CSSProperties | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const accessibleLabel = label || menuLabel || "";

  useLayoutEffect(() => {
    if (!open || disabled) {
      setPortalStyle(null);
      return;
    }
    const updatePosition = () => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      // In jsdom or unmeasured environments, fall back to inline rendering.
      if (rect.width === 0 && rect.height === 0) {
        setPortalStyle(null);
        return;
      }
      const vv = window.visualViewport;
      const vpWidth = vv?.width ?? window.innerWidth;
      const vpHeight = vv?.height ?? window.innerHeight;
      const vpTop = vv?.offsetTop ?? 0;
      const vpLeft = vv?.offsetLeft ?? 0;
      const margin = 8;
      const maxWidth = Math.max(160, Math.min(320, vpWidth - margin * 2));
      const measuredWidth = popoverRef.current?.offsetWidth ?? 0;
      const targetWidth = Math.min(maxWidth, Math.max(rect.width, measuredWidth || 200));

      let left = rect.left;
      if (left + targetWidth > vpLeft + vpWidth - margin) {
        left = rect.right - targetWidth;
      }
      left = Math.max(vpLeft + margin, Math.min(left, vpLeft + vpWidth - targetWidth - margin));

      const spaceBelow = vpTop + vpHeight - rect.bottom - margin;
      const spaceAbove = rect.top - vpTop - margin;
      const openUpward = spaceBelow < 220 && spaceAbove > spaceBelow;
      const maxHeight = Math.max(120, Math.min(360, (openUpward ? spaceAbove : spaceBelow) - 6));

      if (openUpward) {
        const bottom = Math.max(margin, window.innerHeight - rect.top + 6);
        setPortalStyle({
          position: "fixed",
          left,
          bottom,
          top: "auto",
          right: "auto",
          minWidth: Math.min(maxWidth, Math.max(rect.width, 176)),
          maxWidth,
          maxHeight,
          zIndex: 1260
        });
      } else {
        const top = Math.max(vpTop + margin, rect.bottom + 6);
        setPortalStyle({
          position: "fixed",
          left,
          top,
          bottom: "auto",
          right: "auto",
          minWidth: Math.min(maxWidth, Math.max(rect.width, 176)),
          maxWidth,
          maxHeight,
          zIndex: 1260
        });
      }
    };

    updatePosition();
    const raf = window.requestAnimationFrame(updatePosition);
    const onScroll = (event: Event) => {
      if (popoverRef.current && event.target instanceof Node && popoverRef.current.contains(event.target)) return;
      updatePosition();
    };
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", onScroll, true);
    window.visualViewport?.addEventListener("resize", updatePosition);
    window.visualViewport?.addEventListener("scroll", updatePosition);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", onScroll, true);
      window.visualViewport?.removeEventListener("resize", updatePosition);
      window.visualViewport?.removeEventListener("scroll", updatePosition);
    };
  }, [open, disabled, options.length]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      const target = event.target as Node;
      if (rootRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const popoverNode = open && !disabled ? (
    <div
      ref={popoverRef}
      className={`menu-popover${portalStyle ? " menu-popover-portal" : ""}`}
      style={portalStyle ?? undefined}
    >
      {menuLabel && <div className="menu-caption">{menuLabel}</div>}
      {options.map((option) => {
        const isSelected = selectedValue !== undefined && option.value === selectedValue;
        return (
          <button
            type="button"
            key={option.value}
            className={`menu-item${isSelected ? " active" : ""}`}
            aria-current={isSelected || undefined}
            onClick={() => {
              onSelect(option.value);
              setOpen(false);
            }}
          >
            {option.icon}
            <span className="menu-item-label">{option.label}</span>
            {option.rightLabel !== undefined ? (
              <span className="menu-item-right workspace-number">{option.rightLabel}</span>
            ) : isSelected ? (
              <span className="menu-item-right"><Check size={12} /></span>
            ) : null}
          </button>
        );
      })}
      {footerActions && footerActions.length > 0 ? (
        <>
          <div className="pop-sep" />
          {footerActions.map((action, index) => (
            <button
              type="button"
              key={index}
              className={`menu-item${action.danger ? " danger" : ""}`}
              onClick={() => {
                setOpen(false);
                action.onClick();
              }}
            >
              {action.icon}
              <span className="menu-item-label">{action.label}</span>
            </button>
          ))}
        </>
      ) : null}
    </div>
  ) : null;

  return (
    <div ref={rootRef} className={`menu-control ${className}`}>
      <button
        ref={triggerRef}
        type="button"
        className="menu-trigger"
        title={accessibleLabel || undefined}
        aria-label={accessibleLabel || undefined}
        aria-expanded={open}
        onClick={() => {
          if (!open) {
            const active = document.activeElement;
            if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement) {
              active.blur();
            }
          }
          setOpen((current) => !current);
        }}
        disabled={disabled}
      >
        {icon}
        <span>{label}</span>
        <ChevronDown size={13} />
      </button>
      {popoverNode ? (portalStyle && typeof document !== "undefined" ? createPortal(popoverNode, document.body) : popoverNode) : null}
    </div>
  );
}

