export function AileronMark({ className }: { readonly className?: string }) {
  return (
    <svg
      className={className}
      viewBox="0 0 200 112"
      width="30"
      height="17"
      role="img"
      aria-label="Aileron Technologies"
    >
      <path
        className="fill-foreground"
        d="M 6.00 78.00 L 194.00 6.00 L 183.12 33.19 L 56.94 81.51 L 88.42 106.00 L 68.88 106.00 L 31.85 77.20 L 25.30 79.71 L 59.10 106.00 L 42.00 106.00 Z"
      />
      <path
        className="fill-primary"
        d="M 74.06 84.06 L 178.83 43.94 L 167.95 71.12 L 108.63 93.84 L 124.26 106.00 L 102.27 106.00 Z"
      />
      <path
        className="fill-primary"
        d="M 125.74 96.39 L 163.65 81.87 L 154.00 106.00 L 138.10 106.00 Z"
      />
    </svg>
  );
}
