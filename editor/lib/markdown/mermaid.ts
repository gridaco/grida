import type { DiagramPlugin } from "@streamdown/mermaid";

/** Load the upstream Mermaid renderer when Streamdown renders a diagram. */
export const mermaid: DiagramPlugin = {
  name: "mermaid",
  type: "diagram",
  language: "mermaid",
  getMermaid(config) {
    return {
      initialize(nextConfig) {
        config = nextConfig;
      },
      async render(id, source) {
        const renderConfig = config;
        const { mermaid } = await import("@streamdown/mermaid");
        return mermaid.getMermaid(renderConfig).render(id, source);
      },
    };
  },
};
