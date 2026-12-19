---
title: Image Tools (for AI)
description: Design proposal for generated and enhanced image assets in the canvas.
format: md
tags:
  - internal
  - wg
  - ai
  - editor
---

# Image Tools (for AI)

This proposal describes how agents could generate and enhance visual assets in
the canvas. For the shipped Desktop chat workflow, see
[Generate an image from chat](../../../agent/results.md#generate-an-image-from-chat).

## Key Principles

- Provider-agnostic abstraction over external AI image models
- Credit-aware operations with transparent cost management
- Model selection enables quality vs. speed trade-offs
- Seamless integration with canvas-native image nodes

## Image generation

An agent can generate a visual asset from a description or an image reference.
The chosen model determines the supported dimensions, output formats, cost,
and the kinds of reference it accepts. A generated asset can be placed in the
canvas or explicitly saved for reuse. Keep the prompt and provider attribution
with the result so the designer can understand how it was made.

## Proposed enhancement tools

### `::upscale`

This tool upscales images to higher resolutions while preserving visual quality.

It uses Real-ESRGAN technology to intelligently increase image dimensions, making low-resolution images suitable for high-fidelity design work without visible artifacts or blur.

The tool enables the AI agent to enhance existing images in the canvas, transforming them from reference-quality assets into production-ready content.

**Notes**

- Supports configurable scale factors (default: 4x)
- Maintains visual quality during upscaling
- Works with any input image format (PNG, JPG, WebP)

### `::remove_background`

This tool removes backgrounds from images, isolating subjects for compositing and layering within designs.

It enables the AI agent to extract foreground elements from existing images, creating transparent assets that can be seamlessly integrated into design compositions.

The tool abstracts over multiple background removal models, each optimized for different use cases:

- General-purpose removal for diverse image types
- High-precision removal for complex subjects (hair, transparency, partial occlusion)
- Fast removal for batch processing

**Notes**

- Supports multiple models with different precision/performance characteristics
- Returns transparent PNG images suitable for compositing
- Handles complex edge cases (semi-transparent elements, fine details)

---

## Philosophy

These tools bridge the gap between AI language models and visual design work. They enable AI agents to not just describe visual changes, but to actually generate and manipulate image assets as first-class citizens within the canvas.

By abstracting over provider-specific APIs and model characteristics, the tools present a unified interface that allows AI agents to focus on creative intent rather than technical implementation details.

The credit-aware design ensures that these resource-intensive operations are managed transparently, allowing the system to balance creativity with operational constraints.
