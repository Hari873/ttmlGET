import * as React from "react";
import { X } from "lucide-react";
import { cn } from "../../lib/utils";

interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  maxWidthClass?: string;
}

export function Dialog({
  open,
  onOpenChange,
  title,
  children,
  footer,
  maxWidthClass = "max-w-xl",
}: DialogProps) {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onOpenChange(false);
      }}
    >
      <div
        className={cn(
          "flex w-full max-h-[84vh] flex-col overflow-hidden rounded-lg border border-white bg-black text-white shadow-2xl",
          maxWidthClass
        )}
      >
        <div className="flex items-center justify-between border-b border-white/40 px-4 py-3">
          <h3 className="truncate text-sm font-semibold tracking-tight text-white">
            {title}
          </h3>
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-transparent text-white/80 hover:border-white/50 hover:text-white cursor-pointer"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4">
          {children}
        </div>

        {footer && (
          <div className="flex items-center justify-between gap-2 border-t border-white/40 bg-black px-4 py-3">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}
