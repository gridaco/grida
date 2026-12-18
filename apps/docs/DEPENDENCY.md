# Public docs URL dependencies

The product depends on these canonical documentation routes.

| URL                                                                                                      | Consumer                         |
| -------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `/docs/with-figma/guides/how-to-get-personal-access-token`                                               | Figma access-token guidance      |
| `/docs/with-figma/guides/how-to-get-sharable-design-link`                                                | Figma design-link guidance       |
| `/docs/cli` and its command routes                                                                       | Native CLI help and `grida docs` |
| `/docs/fx/*`                                                                                             | Existing `/fx/docs/*` redirects  |
| `/docs/support/terms-and-conditions`, `/docs/support/privacy-policy`, and `/docs/support/cookies-policy` | Editor legal aliases             |
| `/docs/sitemap.xml`                                                                                      | Editor crawler discovery         |

Use the [parity checker](./scripts/parity/README.md) and
[CLI docs checks](../../scripts/cli-docs/README.md) to verify existing routes.
The [editor redirects and rewrites](../../editor/next.config.ts) define the
external mount and aliases.
