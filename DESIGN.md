---
name: YM-memory Archival Specimen Ledger
description: Host-integrated IDE MCP App design system using hairline-ruled typography, archival mineral accents, and zero-nesting density across 360px side docks and 1280px+ workbenches.
colors:
  spruce-deep: "#0f766e"
  spruce-bright: "#2dd4bf"
  ledger-ground-light: "#f8f9fa"
  ledger-panel-light: "#f1f4f4"
  ledger-surface-light: "#e7eceb"
  ledger-line-light: "#cfd9d7"
  ledger-line-soft-light: "#dfe7e5"
  ledger-ink-light: "#141f1f"
  ledger-muted-light: "#475857"
  ledger-faint-light: "#647674"
  ledger-ground-dark: "#111618"
  ledger-panel-dark: "#171e21"
  ledger-surface-dark: "#1f282c"
  ledger-line-dark: "#2c383d"
  ledger-line-soft-dark: "#222c30"
  ledger-ink-dark: "#e7efef"
  ledger-muted-dark: "#9eb0b0"
  ledger-faint-dark: "#8e9fa0"
  ochre-warning-light: "#b45309"
  ochre-warning-dark: "#f59e0b"
  carmine-refutes-light: "#be123c"
  carmine-refutes-dark: "#fb7185"
  botanical-ok-light: "#047857"
  botanical-ok-dark: "#34d399"
  mineral-cyan-light: "#0e7490"
  mineral-cyan-dark: "#38bdf8"
  slate-neutral-light: "#475569"
  slate-neutral-dark: "#94a3b8"
  taxon-cerulean: "#0369a1"
  taxon-cobalt: "#1d4ed8"
  taxon-umber: "#6d4c41"
  taxon-moss: "#4d7c0f"
typography:
  headline:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", system-ui, sans-serif"
    fontSize: "0.9375rem"
    fontWeight: 650
    lineHeight: 1.35
  title:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", system-ui, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 650
    lineHeight: 1.4
    letterSpacing: "-0.01em"
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: 1.48
  label:
    fontFamily: "-apple-system, BlinkMacSystemFont, \"Segoe UI\", \"PingFang SC\", \"Microsoft YaHei\", system-ui, sans-serif"
    fontSize: "0.6875rem"
    fontWeight: 500
    lineHeight: 1.45
  mono:
    fontFamily: "ui-monospace, SFMono-Regular, \"Cascadia Mono\", Consolas, monospace"
    fontSize: "0.6875rem"
    fontWeight: 600
    lineHeight: 1.5
rounded:
  sm: "4px"
  md: "5px"
  pill: "999px"
spacing:
  sp1: "4px"
  sp2: "8px"
  sp3: "12px"
  gap: "8px"
components:
  button-primary:
    backgroundColor: "{colors.spruce-deep}"
    textColor: "#ffffff"
    rounded: "{rounded.sm}"
    padding: "4px 9px"
  button-secondary:
    backgroundColor: "{colors.ledger-panel-light}"
    textColor: "{colors.ledger-ink-light}"
    rounded: "{rounded.sm}"
    padding: "4px 9px"
  taxon-shelf:
    backgroundColor: "{colors.ledger-panel-light}"
    textColor: "{colors.ledger-ink-light}"
    rounded: "{rounded.sm}"
    padding: "2px 8px"
  specimen-strip:
    backgroundColor: "{colors.ledger-ground-light}"
    textColor: "{colors.ledger-ink-light}"
    rounded: "{rounded.sm}"
    padding: "6px 8px"
---

# Design System: YM-memory Archival Specimen Ledger

## Overview

**Creative North Star: "The Archival Specimen Ledger"**

YM-memory is an IDE MCP App plugin workbench designed for solo scientific computing research and software engineering. Instead of generic boxed SaaS cards or unaligned web admin chrome, every view treats stored memories, corpus turns, and runs as auditable archival specimens ruled by crisp 1px borders, tabular numbers, mineral semantic color dots, and host-injected background/foreground tokens.

Because the panel lives primarily inside `360–480px` Antigravity IDE and Codex side panes (and expands to `1280px+` for graph navigation), clarity at narrow width governs every structural choice.

**Key Characteristics:**
- Host-adaptive dark/light grounds via `hostContext.styles.variables` (`--color-background-*`, `--color-text-*`, `--color-border-*`, `--font-sans`) with explicit `data-theme="dark" | "light"` fallbacks.
- Deep mineral spruce primary accent (`#0f766e` light / `#2dd4bf` dark), warm ochre reserved for pending/unverified states, and oxide carmine (`#be123c` / `#fb7185`) reserved strictly for contradictions, refutations, and critical alerts.
- Uniform `1.5px` stroke inline SVG icons built via `document.createElementNS`, replacing all decorative Unicode glyphs and preventing any `innerHTML =` usage.
- Flat hairline dividers instead of nested cards inside panels or open list drawers.

## Colors

| Role | Light Value / Binding | Dark Value / Binding | Usage |
|---|---|---|---|
| Background (`--bg`) | `var(--color-background-primary, #f8f9fa)` | `var(--color-background-primary, #111618)` | Page ground, modal surface, inputs, specimen strip |
| Panel (`--panel`) | `var(--color-background-secondary, #f1f4f4)` | `var(--color-background-secondary, #171e21)` | Workspace sections, IDE outline, graph canvas stage |
| Surface (`--surface`) | `var(--color-background-tertiary, #e7eceb)` | `var(--color-background-tertiary, #1f282c)` | Toolbar headers, hover backgrounds, tags, code blocks |
| Border (`--line`) | `var(--color-border-primary, #cfd9d7)` | `var(--color-border-primary, #2c383d)` | Section hairlines, buttons, inputs, table cells |
| Soft Border (`--line-soft`) | `var(--color-border-secondary, #dfe7e5)` | `var(--color-border-secondary, #222c30)` | Row separators inside lists, outline groups, specimen cells |
| Text Primary (`--text`) | `var(--color-text-primary, #141f1f)` | `var(--color-text-primary, #e7efef)` | Titles, body copy, metric figures |
| Text Secondary (`--muted`) | `var(--color-text-secondary, #475857)` | `var(--color-text-secondary, #9eb0b0)` | Form labels, summaries, subtitles |
| Text Tertiary (`--faint`) | `var(--color-text-tertiary, #647674)` | `var(--color-text-tertiary, #8e9fa0)` | Specimen field captions, compact tags (>=4.5:1 contrast) |
| Primary Accent (`--accent`) | `#0f766e` (`--on-accent: #ffffff`) | `#2dd4bf` (`--on-accent: #06221f`) | Primary CTA, active workspace/sub-tab ring, focus & caret |
| Success (`--green`) | `var(--color-text-success, #047857)` | `var(--color-text-success, #34d399)` | Verified status, healthy queue pill, completed states |
| Warning (`--amber`) | `var(--color-text-warning, #b45309)` | `var(--color-text-warning, #f59e0b)` | Pending corpus/authorization/verification counts |
| Danger (`--red`) | `var(--color-text-danger, #be123c)` | `var(--color-text-danger, #fb7185)` | Contradictions, `!N` refutation counts, error alerts |
| Taxon Mineral Palette | `#0f766e`, `#0369a1`, `#b45309`, `#047857`, `#be123c`, `#1d4ed8`, `#6d4c41`, `#4d7c0f`, `#0e7490` | Same 9 mineral hues | `7px` taxon dots in `.taxon-ribbon`, outline tree, SVG nodes |

## Typography

Product `Operate` fixed `rem` scale paired with the host sans stack and `tabular-nums` on all numeric/monospace data (`outline-count`, `outline-alert`, `taxon-count`, `taxon-alert`, `tab-badge`, `metric-chip strong`, `.num`).

| Role | Token | Size | Weight | Line Height | Usage |
|---|---|---|---|---|---|
| Headline | `--fs-lg` | `0.9375rem` (15px) | `650–700` | `1.35` (`text-wrap: balance`) | Inspected specimen detail title (`h3`), ribbon metric figures |
| Title | `--fs-md` | `0.8125rem` (13px) | `650` | `1.4` | Panel headings, markdown subheadings (`.md-heading`), list row titles |
| Body | `--fs-sm` | `0.75rem` (12px) | `400–600` | `1.48–1.65` | Prose (`max-width: 68ch`), buttons, inputs, outline topic names |
| Label / Mono | `--fs-xs` | `0.6875rem` (11px) | `500–600` | `1.45–1.5` | Field labels, specimen provenance strip, badges, JSON diagnostics |

## Layout

- **Viewport-Locked Full-Screen Equal-Gap Architecture**:
  - `html, body` lock cleanly to `100vh` / `100dvh` with `overflow: hidden` (`overflowX = 0`, `overflowY = 0`), as do `.plugin-shell`, `.plugin-main` (`padding: var(--gap)`), and every `.workspace-pane` (`max-width: none; gap: var(--gap)`). The outer plugin page never scrolls.
  - Every data card/panel uses `.card-fill` (`flex: 1 1 0; min-height: 0; overflow: hidden`) paired with fixed non-scrolling headers (`h3`, `.panel-head`, `.drilldown-bar`) and an internal `.card-scroll` body (`overflow-y: auto; overflow-x: hidden; min-height: 0;`), plus optional pinned `.card-foot` (e.g., corpus pagination).
  - Optional/transient wrappers (`.chip-bar:empty`, `.op-live-host:empty`, `.conflict-host:empty`) hide via `:empty { display: none; }` so sibling gaps stay strictly uniform at `--gap: 8px`.
  - `.graph-svg-wrap` sizes synchronously from its measured `clientWidth` × `clientHeight` inside `.ide-canvas` so both the global topic graph and focused radial networks fill the canvas completely.
- **Container-driven breakpoints** (`body { container-type: inline-size; container-name: plugin; }`):
  - **Narrow (`< 520px`, e.g. `360px` & `480px` IDE side panes)**: Search input wraps to full width above the toolbar; `.taxon-ribbon` scrolls horizontally with hidden native scrollbar + right-edge fade mask; topic overview stacks `.ide-outline` (`flex: 1.15 1 0`) over `.narrow-links-panel` (`flex: 1 1 0`, plus `查看关系图` toggle); memory detail drills down hiding the list while preserving container-local list scroll position; `.specimen-strip` uses 2 columns.
  - **Medium (`≥ 520px`)**: Single-row `.compact-search-bar`; 2-column `.fields`; 4-column `.specimen-strip`; 2-column usage summary split.
  - **Below Wide (`< 860px`) Multi-Card Grids**: `.todo-grid` (`1.4fr / 1fr`), `.corpus-subpane-grid.cols-2` (`1fr / 1fr`), `.corpus-subpane-grid.cols-3` (`repeat(3, 1fr)`), `.settings-subpane.models-grid` & `.usage-grid` (`1.35fr / 1fr`), and `.settings-subpane.dream-grid` (`auto / 1fr`) fill full viewport height proportionally with `8px` gaps.
  - **Wide (`≥ 860px`, e.g. `1280px+`)**: `.taxon-ribbon` wraps cleanly without edge mask (`.taxon-name` up to `196px`); `.ide-workbench` renders a full-height `268px` `.ide-outline` beside `.ide-canvas`; `.memory-split.has-detail` splits `minmax(0, 1.35fr)` + full-height `minmax(340px, 440px)` `.memory-detail-col` (fixed `.drilldown-bar` + internal `.detail-scroll`); `.todo-grid`, `.corpus-subpane-grid`, and `.settings-subpane` expand into edge-to-edge equal-gap multi-column grids (`8px` gap).
- **Grid Overflow Protection**: Every single-column grid wrapper sets `grid-template-columns: minmax(0, 1fr); min-width: 0;` so long paths or selects never force horizontal scroll (`scrollWidth <= clientWidth`).

## Elevation & Depth

Flat tonal layering separated exclusively by `1px` `--line` and `--line-soft` hairlines (zero drop shadows, zero gradient fills, zero blur chrome). Inside the viewport-locked shell, fixed chrome bars (`.plugin-header` at `36px`, `.drilldown-bar`, `.panel-head`, `.memory-list-head`, `.card-foot`) stay anchored using solid `--bg` / `--panel` / `--surface` surfaces while content scrolls inside `.card-scroll` containers.

## Shapes

- Small interactive controls (buttons, inputs, `.taxon-shelf`, `.specimen-strip`, `.chat-msg`, graph nodes): `--r-sm` (`4px`).
- Outer panels and drawers (`.panel`, `.ide-outline`, `.graph-stage`, `.modal-card`): `--r-md` (`5px`).
- Count badges and status dots (`.badge`, `.row-pill`, `.tab-badge`, `.taxon-dot`): `999px` / `50%`.
- No asymmetrical one-sided border stripes (`border-left: 3px`) anywhere; full hairline borders or circular mineral dots distinguish role and topic identity.

## Components

- **36px Sticky Plugin Header (`.plugin-header`)**: Tab order `记忆` (landing default) | `待办` (with `.tab-badge`) | `语料与学习` | live status dot | Refresh SVG icon button | Settings SVG icon button.
- **Taxonomic Accession Ribbon (`.taxon-ribbon` / `.taxon-shelf`)**: Horizontally scrollable (`<860px`) or wrapping (`≥860px`) topic shelf chips with mineral dot, title, tabular count, and carmine `!N` alert count; toggles focused topic in both graph and list views.
- **Specimen Provenance Strip (`.specimen-strip` / `.specimen-cell`)**: 2-col (`<520px`) or 4-col (`≥520px`) hairline-ruled ledger table displaying `编号 · 版本`, `发布 · 验证`, `语义关联` (highlighting `反例 N` in `--red`), and `文档来源` relative path.
- **Inline SVG Icons (`svgIcon()`)**: Uniform `16×16` viewBox, `stroke-width: 1.5` (`1.6` in header), `currentColor`, zero `innerHTML =`.
- **Browser Surfaces**: Themed `::selection`, `caret-color: var(--accent)`, thin scrollbars (`6px`), explicit `:focus-visible` (`2px solid var(--accent)`), and subtle `:active` press response (`translateY(0.5px)`).

## Do's and Don'ts

- **Do**: Lock the outer plugin viewport (`overflow: hidden` on `html, body, .plugin-shell, .plugin-main, .workspace-pane`) and put vertical scrolling inside `.card-scroll` containers (`min-height: 0; overflow-y: auto`).
- **Do**: Stretch cards edge-to-edge proportionally via `.card-fill` and multi-column/multi-row grids with strictly uniform `--gap: 8px` inter-card spacing and `:empty { display: none; }` on optional containers.
- **Do**: Rebuild the single-file `ym-memory.mjs` bundle via `npm run build` after editing `ui-src/*` so inline Brotli-11 dashboard assets stay in sync with `src/mcp/dashboard/*`.
- **Do**: Keep nested `.metric-ribbon` / `.usage-card` / `.corpus-reader` inside open rows as flat `border-top` hairline sections rather than nested bordered boxes.
- **Do**: Keep all single-column CSS Grids explicitly bounded with `grid-template-columns: minmax(0, 1fr)`.
- **Don't**: Add outer page scrollbars, arbitrary `max-width` right margins, or uneven card gaps.
- **Don't**: Add external fonts, CDNs, or network fetches (`CSP connectDomains: []` must stay empty).
- **Don't**: Use `innerHTML =`, top-level `document.*` calls before `function showPage(`, purple/lavender default accents, Unicode glyph icons on buttons, or decorative side stripes.
