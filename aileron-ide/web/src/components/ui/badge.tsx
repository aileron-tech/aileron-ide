import { cva, type VariantProps } from "class-variance-authority";
import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export const badgeVariants = cva(
  "inline-flex items-center gap-1 border px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.1em] tabular-nums leading-none",
  {
    variants: {
      variant: {
        default: "border-border bg-secondary text-muted-foreground",
        accent: "border-primary bg-accent text-accent-foreground",
        success: "border-ok bg-ok-surface text-ok",
        destructive: "border-destructive bg-err-surface text-destructive",
        warning: "border-warn bg-warn-surface text-warn",
        outline: "border-border bg-transparent text-foreground",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

export interface BadgeProps
  extends HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}
