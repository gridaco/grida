import defaultComponents from "fumadocs-ui/mdx";
import type { MDXComponents } from "mdx/types";

export function docsComponents(components?: MDXComponents): MDXComponents {
  return { ...defaultComponents, ...components };
}
