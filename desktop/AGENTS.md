# Desktop renderer UI

The bundled Vite renderer under [`renderer/`](renderer) serves the Desktop UI at
`grida-app://desktop`. The reusable Desktop screens live in the editor's
[`scaffolds/desktop`](../editor/scaffolds/desktop) tree. The hosted editor
supplies Desktop sign-in, account, and service endpoints.

Use `@app/ui/mira/components/*` for Desktop-owned UI. These are the shadcn
Base Mira components built on Base UI, with preset `b1D0dv72`. The existing
`@app/ui/components/*` set serves the web editor, Forms, and shared features
that still depend on it. Keep a compound component's root, triggers, and content
on the same primitive library.

[`renderer/app.css`](renderer/app.css) loads the editor's base styles and then
[`renderer/mira.css`](renderer/mira.css). The latter overrides tokens for the
main Desktop renderer, so both component sets read those values there. Put
Desktop-wide token choices in `mira.css`. Apply feature-specific sizing,
spacing, and visual overrides at their call sites using the primitive's props,
`className`, or a stylesheet scoped to those call sites. Keep the registry's
component styling in the shared primitives.

Some Desktop features still consume shared AI Elements, the legacy tooltip
provider, the waveform, or bespoke Radix controls. The standalone chat-deletion
window has its own stylesheet entry. Check the relevant consumer and build
entry when changing shared UI or removing a dependency.

[Issue #1216](https://github.com/gridaco/grida/issues/1216) tracks signed-in QA,
remaining legacy consumers, and the conditions for completing the cutover.
