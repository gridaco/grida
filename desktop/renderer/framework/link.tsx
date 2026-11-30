import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { isLocalNavigation, useRouter } from "./navigation";

type LinkProps = ComponentPropsWithoutRef<"a"> & {
  prefetch?: boolean | null;
  replace?: boolean;
  scroll?: boolean;
};

export default forwardRef<HTMLAnchorElement, LinkProps>(function Link(
  { href, onClick, prefetch: _prefetch, replace, scroll, ...props },
  ref
) {
  const router = useRouter();
  return (
    <a
      {...props}
      ref={ref}
      href={href}
      onClick={(event) => {
        onClick?.(event);
        if (
          event.defaultPrevented ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.shiftKey ||
          props.download != null ||
          (props.target && props.target !== "_self") ||
          !href
        )
          return;
        const target = new URL(href, location.href);
        if (
          !isLocalNavigation(target) ||
          !target.pathname.startsWith("/desktop/")
        )
          return;
        event.preventDefault();
        (replace ? router.replace : router.push)(target.href, { scroll });
      }}
    />
  );
});
