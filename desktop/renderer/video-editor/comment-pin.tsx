import type { CSSProperties } from "react";

export function VideoCommentPin({
  className = "",
  hidden,
  style,
}: {
  className?: string;
  hidden?: boolean;
  style?: CSSProperties;
}) {
  return (
    <div
      className={`pointer-events-none grid size-[26px] -translate-y-full place-items-center rounded-[50%_50%_50%_3px] bg-blue-500 text-white shadow-md ${className}`}
      data-role="comment-mark"
      aria-hidden="true"
      hidden={hidden}
      style={style}
    >
      <svg
        viewBox="0 0 24 24"
        className="size-4"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M21 11.5a8.4 8.4 0 0 1-8.5 8.5H3l1.7-4A8.5 8.5 0 1 1 21 11.5Z" />
      </svg>
    </div>
  );
}
