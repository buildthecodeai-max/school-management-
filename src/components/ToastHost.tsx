"use client";

import { useEffect, useState } from "react";

export const TOAST_EVENT = "app:toast";

/** Shows a short confirmation that outlives the form that raised it. Mounted once in the portal shell. */
export function ToastHost() {
  const [items, setItems] = useState<{ id: number; message: string }[]>([]);
  useEffect(() => {
    let next = 1;
    const onToast = (e: Event) => {
      const message = String((e as CustomEvent<string>).detail ?? "");
      if (!message) return;
      const id = next++;
      setItems((cur) => [...cur.slice(-2), { id, message }]);
      window.setTimeout(() => setItems((cur) => cur.filter((t) => t.id !== id)), 6000);
    };
    window.addEventListener(TOAST_EVENT, onToast);
    return () => window.removeEventListener(TOAST_EVENT, onToast);
  }, []);
  if (items.length === 0) return null;
  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex max-w-sm flex-col gap-2 print:hidden" role="status" aria-live="polite">
      {items.map((t) => (
        <p key={t.id} className="pointer-events-auto rounded-lg bg-green-600 px-4 py-2.5 text-sm text-white shadow-lg" data-testid="toast">{t.message}</p>
      ))}
    </div>
  );
}
