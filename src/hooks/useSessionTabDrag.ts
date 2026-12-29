import {
  cloneElement,
  isValidElement,
  useEffect,
  useRef,
  useState,
  type HTMLAttributes,
  type PointerEvent,
} from "react";
import type { TabsProps } from "@arco-design/web-react";

interface TabDrag {
  pointerId: number;
  startX: number;
  active: boolean;
}

interface DropTarget {
  id: string;
  side: "before" | "after";
}

interface TabAttributes extends HTMLAttributes<HTMLElement> {
  "data-session-tab": string;
  "data-dragging"?: boolean;
  "data-drop-side"?: DropTarget["side"];
}

// Drop onto the hovered tab's slot. Re-read bounds after scrolling and
// include its close button so the target doesn't change across one title.
function dropTarget(event: PointerEvent<HTMLElement>): DropTarget | undefined {
  const { currentTarget: source, clientX, clientY } = event;
  const { left, right, top, bottom } = source.getBoundingClientRect();
  if (clientY < top || clientY > bottom) return;
  if (clientX >= left && clientX <= right) return;

  const after = clientX > right;
  let target: DropTarget | undefined;
  let tab = after ? source.nextElementSibling : source.previousElementSibling;
  while (tab instanceof HTMLElement && tab.dataset.sessionTab) {
    target = { id: tab.dataset.sessionTab, side: after ? "after" : "before" };
    const rect = tab.getBoundingClientRect();
    if (after ? clientX <= rect.right : clientX >= rect.left) break;
    tab = after ? tab.nextElementSibling : tab.previousElementSibling;
  }
  return target;
}

export function useSessionTabDrag(
  onMove: (sessionId: string, targetId: string) => void,
): NonNullable<TabsProps["renderTabTitle"]> {
  const dragRef = useRef<TabDrag>();
  const suppressClick = useRef(false);
  const [preview, setPreview] = useState<{
    source: string;
    target?: DropTarget;
  }>();

  function clear() {
    dragRef.current = undefined;
    setPreview(undefined);
  }

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || !dragRef.current) return;
      // Cancel the drag before xterm can forward Escape to the remote shell.
      event.preventDefault();
      event.stopPropagation();
      suppressClick.current = true;
      clear();
    }
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("blur", clear);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("blur", clear);
    };
  }, []);

  // Tauri owns native drag/drop for file transfers. Capture the pointer on
  // Arco's title instead, excluding its close button and the fixed home tab.
  return (title, { key, editable }) => {
    if (!editable || !isValidElement<TabAttributes>(title)) return title;
    const id = String(key);
    return cloneElement(title, {
      "data-session-tab": id,
      "data-dragging": preview?.source === id || undefined,
      "data-drop-side":
        preview?.target?.id === id ? preview.target.side : undefined,
      onPointerDown(event) {
        if (event.button !== 0 || dragRef.current) return;
        suppressClick.current = false;
        if (event.pointerType === "touch") return;
        if ((event.target as Element).closest('[role="button"]')) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        dragRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          active: false,
        };
      },
      onPointerMove(event) {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        if (!drag.active && Math.abs(event.clientX - drag.startX) < 5) return;
        drag.active = true;
        suppressClick.current = true;
        const target = dropTarget(event);
        setPreview((current) =>
          current?.source === id && current.target?.id === target?.id
            ? current
            : { source: id, target },
        );
      },
      onPointerUp(event) {
        const drag = dragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        const target = drag.active && dropTarget(event);
        clear();
        if (target) onMove(id, target.id);
      },
      onPointerCancel: clear,
      onLostPointerCapture: clear,
      onClickCapture(event) {
        if (suppressClick.current && event.detail > 0) {
          event.stopPropagation();
          suppressClick.current = false;
        }
      },
    });
  };
}
