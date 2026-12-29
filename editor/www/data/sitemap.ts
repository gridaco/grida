import type { ResourceTypeIconName } from "@/components/resource-type-icon";

export namespace sitemap {
  // These apps own their entire path prefix on grida.co (see next.config.ts).
  const mountedSites = {
    blog: "/blog",
    docs: "/docs",
    examples: "/examples",
    fx: "/fx",
    thebundle: "/bundle",
  };

  // Only these exact paths redirect to another site.
  const outboundRedirects = {
    slack: "/join-slack",
    privacy: "/privacy",
    toc: "/terms",
    cookies: "/cookies-policy",
  };

  export const links = {
    ...mountedSites,
    ...outboundRedirects,
    x: "https://x.com/grida_co",
    github: "https://github.com/gridaco",
    github_grida: "https://github.com/gridaco/grida",
    dashboard: "/dashboard",
    downlaods: "/downloads",
    packages: "/packages",
    ai_models: "/ai/models",
    ai_gateway: "/ai/gateway",
    ai_playground: "/ai/playground",
    sdk: "/sdk",
    tools: "/tools",
    library: "/library",
    brand: "/brand",
    releases_latest: "https://github.com/gridaco/grida/releases/latest",
    issues_new: "https://github.com/gridaco/grida/issues/new/choose",
    pricing: "/pricing",
    // TODO:
    docs_canvas_sdk: "/docs/canvas/sdk",
    contact: "/contact",
    database: "/database",
    forms: "/forms",
    forms_ai: "/forms/ai",
    canvas: "/canvas",
    slides: "/canvas/slides",
    svg: "/svg",
    svg_editor: "/svg/examples/default",
    svg_editor_docs: "/packages/@grida/svg-editor",
    npm_svg_editor: "https://www.npmjs.com/package/@grida/svg-editor",
    dotcanvas: "/dotcanvas",
    npm_dotcanvas: "https://www.npmjs.com/package/dotcanvas",
    github_dotcanvas: "https://github.com/gridaco/grida/tree/main/packages/dotcanvas",
    dotcanvas_spec:
      "https://github.com/gridaco/nothing/blob/main/docs/wg/format/canvas.md",
    schema_dotcanvas_v1: "https://grida.co/schema/dotcanvas/v1.json",
    west: "/west",
    signin: "/sign-in",
    cta: "/dashboard/new?plan=free",
    playground: "/playground",
    playground_forms: "/playground/forms",
    figma_assistant: "/figma/assistant",
    figma_vscode: "/figma/vscode",
    book15: "https://cal.com/universe-from-grida/15min",
    book30: "https://cal.com/universe-from-grida/30min",
    studio: "https://grida.studio",
    corssh: "https://cors.sh",
    fonts: "https://fonts.grida.co",
    icons: "https://icons.grida.co",
    changelog: "https://x.com/univ___erse",
  };

  const roots = Object.values(mountedSites);
  const redirects = new Set(Object.values(outboundRedirects));

  /** Only root-relative pages owned by this app use the Next.js router. */
  export function usesAppRouter(href: string): boolean {
    if (!href.startsWith("/") || href.startsWith("//")) return false;
    const path = href.split(/[?#]/, 1)[0].replace(/\/+$/, "");
    return (
      !redirects.has(path) &&
      !roots.some((root) => path === root || path.startsWith(root + "/"))
    );
  }

  export type Item = {
    icon?: ResourceTypeIconName;
    title: string;
    href: string;
    description?: string;
  };

  export const items = {
    downloads: {
      title: "Downloads",
      href: links.downlaods,
      description: "Get Grida Desktop App",
    } satisfies Item,
    brand: {
      title: "Brand",
      href: links.brand,
      description: "Logos and brand assets",
    } satisfies Item,
    docs: {
      title: "Docs",
      href: links.docs,
      description: "Docs, Guides, Tutorials and API",
    } satisfies Item,
    thebundle: {
      title: "The Bundle",
      href: links.thebundle,
      description: "Collection of 3D Illustrations",
    } satisfies Item,
    joinslack: {
      title: "Join Slack",
      href: links.slack,
      description: "Join our Slack channel, chat with founders!",
    } satisfies Item,
    contact: {
      title: "Contact",
      href: links.contact,
      description: "Have questions? Contact Us",
    } satisfies Item,
    database: {
      icon: "database",
      title: "Database",
      href: links.database,
      description: "Manage data, create pipelines & endpoints",
    } satisfies Item,
    forms: {
      icon: "v0_form",
      title: "Forms",
      href: links.forms,
      description: "Get user responses, Launch MVP",
    } satisfies Item,
    canvas: {
      icon: "palette",
      title: "Canvas",
      href: "/index/canvas",
      description: "Design Components and Websites",
    } satisfies Item,
    fx: {
      icon: "workflow",
      title: "Workflows",
      href: links.fx,
      description: "Models, tools, and checks in one workflow",
    } satisfies Item,
    ai_gateway: {
      icon: "ai",
      title: "AI Gateway",
      href: links.ai_gateway,
      description: "One API for creative models and generation",
    } satisfies Item,
    slides: {
      icon: "slides",
      title: "Slides",
      href: "/slides",
      description: "Presentations on a real canvas",
    } satisfies Item,
    svg: {
      icon: "shapes",
      title: "SVG",
      href: links.svg,
      description: "The clean SVG editor & SDK",
    } satisfies Item,
    library: {
      icon: "folder",
      title: "Library",
      href: links.library,
      description: "Free hand picked design resources",
    } satisfies Item,
    examples: {
      title: "Examples",
      href: links.examples,
      description: "Explore and download editable projects",
    } satisfies Item,
    fonts: {
      title: "Fonts",
      href: links.fonts,
      description: "Open fonts for commercial use",
    } satisfies Item,
    icons: {
      title: "Icons",
      href: links.icons,
      description: "Open source icons & API",
    } satisfies Item,
    tools: {
      title: "Tools",
      href: links.tools,
      description: "Collection of Design Tools for your Daily work",
    } satisfies Item,
    west: {
      title: "WEST (beta)",
      href: links.west,
      description: "Welcome to West of referral marketing",
    } satisfies Item,
    figma_assistant: {
      title: "Figma Assistant",
      href: links.figma_assistant,
      description: "AI powered Design Assistant",
    } satisfies Item,
    figma_vscode: {
      title: "Grida VSCode Extension",
      href: links.figma_vscode,
      description: "Grida VSCode Extension",
    } satisfies Item,
    studio: {
      title: "Grida Studios",
      href: links.studio,
      description: "Team behind Grida",
    } satisfies Item,
    cors: {
      title: "CORS.SH",
      href: links.corssh,
      description: "CORS Proxy",
    } satisfies Item,
  };

  export namespace print {
    export const links = {
      contact: "/print/~/contact",
      order: "/print/~/order",
      templates: "/print/~/templates",
      materials: "/print/~/materials",
      design: "/print/~/design",
      ordercustom: "/print/~/order/custom",
    };
  }
}
