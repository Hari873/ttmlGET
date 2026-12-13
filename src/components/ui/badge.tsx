import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../../lib/utils";

const badgeVariants = cva(
  "inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap",
  {
    variants: {
      variant: {
        default: "border-white/50 text-white bg-black",
        solid: "border-white bg-white text-black",
        success: "border-emerald-400/80 text-emerald-300 bg-black",
        info: "border-sky-400/80 text-sky-300 bg-black",
        warning: "border-amber-400/80 text-amber-300 bg-black",
        destructive: "border-red-400/80 text-red-300 bg-black",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}
