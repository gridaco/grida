export const NATIVE_CHAT_WINDOW_PARAM = "chat-window";
export const CHAT_WINDOW_FILM_ENTRY = "film-entry";

export function isNativeChatWindowUrl(url: URL): boolean {
  return (
    url.pathname === "/desktop/workspace" &&
    url.searchParams.get(NATIVE_CHAT_WINDOW_PARAM) === "1"
  );
}
