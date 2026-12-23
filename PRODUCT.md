# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Solo scientific computing researcher and software engineer (YM) working daily in Antigravity IDE and Codex Desktop across MATLAB/GPU/CUDA performance engineering, statistical machine learning, academic paper writing, and local tooling development.

## Product Purpose

YM-memory is a local, file-first, versioned memory library and incremental learning workbench exposed as an MCP Apps plugin panel inside the IDE. Its primary daily job is letting the user open the Memory Workbench directly to navigate topic outlines and relationship graphs, search and inspect verified/candidate memories, and hand relevant knowledge back into active IDE conversations or editor tabs. Secondary workflows cover handling pending todos/conflicts/review items and triaging, reading, and learning from local conversation corpus.

## Positioning

Unlike opaque cloud vector memory services, YM-memory stores every memory entry as a local, auditable, versioned Markdown document with strict separation between verification state and publication state, hierarchical topic cognitions with explicit contradiction/refutation alerts, 4-layer anti-pollution corpus triage, and lease- and budget-guarded incremental learning.

## Operating Context

Opened primarily inside an IDE side pane (`360–480px` narrow dock) during active coding and research sessions, and expanded to wide split or fullscreen views (`1280px+`) for topic architecture graph exploration and corpus review. Runs inside Antigravity IDE and Codex Desktop across both light and dark host themes over a local stdio MCP server (`ym-memory.mjs mcp`).

## Capabilities and Constraints

- **Primary workspace order**: Memory Workbench (`记忆`) leads as the default landing view (topic outline/graph, search, detail inspection, and native IDE actions), with Todos & Conflicts (`待办`) and Corpus & Learning (`语料与学习`) in secondary tabs, plus a dedicated Settings drawer (`模型与凭据`, `自动学习`, `用量与系统`).
- **Complete feature parity**: Must preserve all existing capabilities — topic cognition outline and interactive graph, memory search/filter/create/edit/archive/verify/provenance, inline conflict resolution, corpus full-conversation reader, zero-cost noise triage, manual and scheduled Dreaming learning, 4-line cost/cache-hit accounting, and provider/credential management.
- **Host & runtime constraints**:
  - Must fit IDE narrow sidebars (`360–480px`) with zero horizontal overflow and scale into a multi-column workbench at `1280px+`.
  - **Viewport-locked zero outer scroll & full-screen proportional card fill**: The plugin shell must lock cleanly to the viewport height (`100vh` / `100dvh` with `overflow: hidden`) with **zero outer page vertical or horizontal scrolling**; every scrollable panel/card/drawer must manage its own vertical scroll (`overflow-y: auto; min-height: 0;`). Cards and workbenches must stretch edge-to-edge to fill 100% of available screen space proportionally (zero `max-width` dead margins, zero trailing empty voids) with strictly uniform equal inter-card spacing (`--gap: 8px`).
  - Must adapt to Antigravity / Codex host light and dark themes via host-injected CSS variables (`hostContext.styles.variables`), integrating as a plugin panel rather than an isolated web admin site.
  - Must ship as a single self-contained offline HTML MCP resource (`CSP connectDomains: []`, zero external network/CDN/font requests, inline KaTeX math rendering, zero `innerHTML =`).
  - Must preserve compatibility with already-running MCP server processes (rebuild the single-file `ym-memory.mjs` bundle from `ui-src/*` via `npm run build` and use graceful fallback when newer RPC fields are unavailable).

## Evidence on Hand

Real local memory library storing versioned Markdown memories organized under the Pure 5+1 architecture (`self` / `project` / `knowledge` / `idea` / `craft` + cold `corpus`), local Antigravity & Codex corpus archives, and usage ledger records with cost and cache-hit statistics. No commercial pricing, customer logos, or testimonials exist and none may be fabricated.

## Product Principles

1. **Memory Workbench First**: Open directly into topic navigation, memory retrieval, and IDE handoff (`附加到对话` / `在编辑器打开`); keep operational queues (`待办`, `语料与学习`, `设置`) one click away without burying daily reading.
2. **Earned IDE Familiarity**: Behave like a native IDE tool panel — high signal density, consistent predictable controls, and complete interaction states (`default`, `hover`, `focus`, `active`, `disabled`, `loading`, `error`, `empty`).
3. **Auditable Truth Over Decoration**: Surface verification state, contradiction/refutation alerts, provenance links, and real cost/progress figures directly instead of decorative chrome or placeholder metrics.
4. **Narrow-First, Wide-Capable**: Every workflow must remain crisp and unclipped at `360px` side-pane width while making purposeful use of multi-column layouts at `1280px+`.
