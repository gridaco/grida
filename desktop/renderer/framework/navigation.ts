import { useMemo, useSyncExternalStore } from "react";

const historyChanged = "grida-history-changed";

// Shared screens also call the History API directly to update their URL.
for (const method of ["pushState", "replaceState"] as const) {
  const update = history[method].bind(history);
  history[method] = (data, unused, url) => {
    update(data, unused, url);
    window.dispatchEvent(new Event(historyChanged));
  };
}

export function isLocalNavigation(target: URL) {
  return (
    target.protocol === location.protocol &&
    target.host === location.host &&
    !target.username &&
    !target.password
  );
}

function navigate(href: string, replace: boolean, scroll = true) {
  const target = new URL(href, window.location.href);
  if (!isLocalNavigation(target)) {
    if (replace) window.location.replace(target.href);
    else window.location.assign(target.href);
    return;
  }

  if (replace) window.history.replaceState(null, "", target);
  else window.history.pushState(null, "", target);
  if (scroll) window.scrollTo(0, 0);
}

const router = {
  push(href: string, options?: { scroll?: boolean }) {
    navigate(href, false, options?.scroll);
  },
  replace(href: string, options?: { scroll?: boolean }) {
    navigate(href, true, options?.scroll);
  },
  back: () => window.history.back(),
  forward: () => window.history.forward(),
  refresh: () => window.location.reload(),
};

export function useRouter() {
  return router;
}

function subscribe(listener: () => void) {
  window.addEventListener("popstate", listener);
  window.addEventListener(historyChanged, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener(historyChanged, listener);
  };
}

function getLocation() {
  return window.location.href;
}

export function useSearchParams() {
  const href = useSyncExternalStore(subscribe, getLocation);
  return useMemo(() => new URL(href).searchParams, [href]);
}

export function usePathname() {
  return new URL(useSyncExternalStore(subscribe, getLocation)).pathname;
}
