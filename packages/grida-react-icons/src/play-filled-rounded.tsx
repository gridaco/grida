export default function PlayFilledRoundedIcon({
  className,
  ...props
}: React.ComponentProps<"svg">) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      width={24}
      height={24}
      className={className}
      {...props}
    >
      <path d="M6 4.55a1.2 1.2 0 0 1 1.81-1.03l12.7 7.45a1.2 1.2 0 0 1 0 2.06l-12.7 7.45A1.2 1.2 0 0 1 6 19.45Z" />
    </svg>
  );
}
