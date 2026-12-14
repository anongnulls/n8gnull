# Web UI

## Primitives

Look for an existing control in [components/ui](../../apps/web/src/components/ui) before
building a new one. Select a `variant` or `size` and put layout classes for width, flex,
margin and position on the parent. Add a reusable variant to the shared component when
several features need it. Keep feature-specific treatments with that feature.

Use raw controls for behavior that falls outside the primitives, such as resize handles,
editor surfaces or custom swatches. The `shadcn/no-restyle` rule checks for overrides
to primitive styles.

## Styles

Use Tailwind classes in the component that renders the element. Reserve global rules in
[index.css](../../apps/web/src/index.css) for generated Markdown, imperative DOM, custom
elements, shadow roots, animations, runtime theme variables and desktop integration.
Use inline values for dimensions or variables computed at runtime. Use `@variant dark`
and `@variant light` for appearance-specific rules.

The [Appearance panel](../../apps/web/src/components/settings/AppearanceSettingsPanel.tsx)
controls the theme selection. Check [themePalette.ts](../../apps/web/src/themePalette.ts)
before hardcoding colors. Try a change in the default monochrome theme, switch to a color
theme in Settings → Appearance, then switch back. Verify light and dark surfaces, keyboard
focus, selection, errors and disabled states. Keep image and preview content in its
original colors and check that open panels pick up the switch without a reload.

## Composition

The composer banners illustrate how to reuse UI.

- [ComposerBanner](../../apps/web/src/components/chat/ComposerBanner.tsx) exports slots.
  Each slot owns its classes, accepts `className`, merges classes with `cn` and spreads
  remaining props. `Root` accepts variants and density. A slot that needs a control renders
  `Button`.
- [ComposerBannerStack](../../apps/web/src/components/chat/ComposerBannerStack.tsx)
  combines the slots and manages priority, expand and collapse, and dismissal transitions.

Reuse the slots for new banners. If several callers repeat a treatment, add a variant or
slot to the shared component.

## Handlers in large components

A long-lived callback can retain values from an earlier render, including thread and
configuration data. In large components such as `ChatView` and `ChatComposer`, write plain
functions for local calls. Use [useStableCallback](../../apps/web/src/hooks/useStableCallback.ts)
when an event handler or effect needs a stable reference that calls the latest committed
function.

The hook updates its reference during commit. Calling it while rendering can read the previous
commit's function. If work after an `await` must act on the original render, keep those inputs
explicit. For a function passed to a child that calls it during render, consider a module-level
factory capturing just the required inputs.

## Thread pop-out windows

[ThreadPopoutHost](../../apps/web/src/components/ThreadPopoutHost.tsx) uses a React portal
to render a thread into another document. When the desktop host supports opening the window,
the thread shares the main page's connections, atoms, drafts and pending sends. A placeholder
keeps the editor in one window at a time. [The pop-out store](../../apps/web/src/threadPopoutStore.ts)
tracks open windows and mirrors styles.

- Use `useOwnerWindow()` or an element's `ownerDocument` to find selection, focus, sizes and
  event targets. Events and parsed markup can come from the other window. Use
  `isElementOfAnyWindow()` for cross-window element checks.
- Pass the window as `view` to a shortcut scope. Mount popups with `usePortalContainer()`
  so menus open beside the thread. A portal targeting the global `document.body` lands
  in the main window.
- Check keyboard focus, closing a window and returning to the thread in the actual desktop
  host. Exercise both windows with the main window covered or minimized.

## React Compiler

Compiler diagnostics can identify functions skipped during optimization. Check for ref reads
during render, state updates inside effects and calls that mix derived values with hooks.
Use plain functions for helpers that call no hooks. Keep the `use` prefix for hooks.
Prefer compiler memoization over adding `useMemo`, `useCallback` or a `"use memo"` directive.

Run `pnpm lint` and the [compiler coverage test](../../apps/web/src/reactCompilerCoverage.test.ts)
after changing hook patterns. The test compiles web source files with diagnostics enabled and
can catch bailouts that lint misses, including some `try` and `finally` paths.
