---
title: Renderer bridge
description: How the bundled Desktop renderer gains native capabilities and how hosted sign-in and account pages stay outside that boundary.
keywords: [desktop, renderer, bridge, capability-boundary, grida-sec-004]
format: md
tags:
  - internal
  - wg
  - desktop
---

# Renderer bridge

Desktop ships its product screens, native bridge, and host services in one
application package. These components advance together when a user installs
an update. A web deployment can update hosted sign-in, account pages, and
service APIs independently of the application package.

The workstation relies on local workspace access and native operations. The
web editor relies on browser capabilities and web services. The two surfaces
can share domain components whose inputs and actions make sense on both hosts.

## The capability boundary

A renderer receives the Desktop bridge when its top-level document comes from
the application origin and occupies an admitted Desktop route. The native
host checks the exact window, frame, role, route, and requested operation
when it admits a call. Navigation out of the admitted surface ends that
document's authority.

The entry role limits the operations the document can invoke. Sign-in can
start a browser handoff. Onboarding can choose and register a workspace.
Workspace and file windows can exercise the capabilities assigned to their
current content. The native host owns access to workspace files, sidecar
credentials, and provider requests. [Process model](./process-model.md) ·
[Desktop security](./agent-security.md)

Hosted account pages render in an isolated window with the Desktop account
session. They use the existing Supabase login and operate as web content with
ordinary web permissions. General-purpose browser tabs use a separate session.
The account window and the general-purpose browser both lack the Desktop
bridge and private workspace protocols. [Built-in browser](./browser.md) ·
[Desktop sign-in and browser boundaries](https://github.com/gridaco/grida/blob/main/SECURITY.md)

## Version compatibility

The packaged renderer and its bridge have a common release identity. The
native host enforces a separately configured support floor against the full
installed version. An installed version below that floor reaches local update
recovery. The policy names a verified release for manual installation, which
can be newer than the floor. [Desktop release runbook](../../contributing/desktop-release.md#desktop-support-policy)

The bridge and service contracts still describe which operations the current
host supports. Runtime availability can depend on the installed platform,
the entry role, the active workspace, and the available provider. Hosted APIs
have their own compatibility obligations to installed clients.

## See also

- [Resource loading](./resource-loading.md) describes how workspace bytes
  reach the renderer.
- [Process model](./process-model.md) assigns state and capabilities to the
  native host, its workers, and the renderer.
- [Desktop agent authority](./agent-sandbox-wrap.md) covers confinement and
  provider egress.
