import { cva, type VariantProps } from "class-variance-authority";
import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

const alertVariants = cva("relative w-full border border-l-4 p-4", {
  variants: {
    variant: {
      default: "border-border border-l-primary bg-card text-foreground",
      success: "border-ok border-l-ok bg-ok-surface text-ok",
      warning: "border-warn border-l-warn bg-warn-surface text-warn",
      destructive: "border-destructive border-l-destructive bg-err-surface text-destructive",
    },
  },
  defaultVariants: {
    variant: "default",
  },
});

export interface AlertProps
  extends HTMLAttributes<HTMLDivElement>,
    VariantProps<typeof alertVariants> {}

export function Alert({ className, variant, ...props }: AlertProps) {
  return <div role="status" className={cn(alertVariants({ variant }), className)} {...props} />;
}

export function AlertTitle({ className, ...props }: HTMLAttributes<HTMLHeadingElement>) {
  return (
    <h4
      className={cn("font-mono text-xs font-semibold uppercase tracking-[0.1em]", className)}
      {...props}
    />
  );
}

export function AlertDescription({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("mt-1 text-sm text-foreground", className)} {...props} />;
}
