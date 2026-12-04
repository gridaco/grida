export default function PauseFilledRoundedIcon({
  className,
  ...props
}: React.ComponentProps<"svg">) {
  return (
    <svg
      height={24}
      width={24}
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="currentColor"
      className={className}
      {...props}
    >
      <rect x="5" y="3" width="5" height="18" rx="1.4" />
      <rect x="14" y="3" width="5" height="18" rx="1.4" />
    </svg>
  );
}
