<div align="center">

<img src="./assets/banner.png" alt="chorus-bot banner" width="100%" />

# chorus-bot

**A dual-speed, event-driven TypeScript framework for persona-first, non-blocking AI companions.**

*One silent conductor. Many background workers. One natural voice.*

<p>
  <a href="./README.md"><strong>English</strong></a> ·
  <a href="./README.zh-CN.md">简体中文</a>
</p>

<p>
  <img src="https://img.shields.io/badge/TypeScript-5.x-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22" />
  <img src="https://img.shields.io/badge/Monorepo-pnpm%20%2B%20Turborepo-EF4444?style=flat-square&logo=turborepo&logoColor=white" alt="pnpm + Turborepo" />
  <img src="https://img.shields.io/badge/MCP-Ready-6366F1?style=flat-square" alt="MCP Ready" />
  <img src="https://img.shields.io/badge/License-MIT-F59E0B?style=flat-square" alt="MIT License" />
</p>

<p>
  <a href="#-why-chorus-bot">Why chorus-bot</a> ·
  <a href="#-architecture">Architecture</a> ·
  <a href="#-four-speech-postures">Speech Postures</a> ·
  <a href="#-monorepo-layout">Monorepo</a> ·
  <a href="#-quick-start">Quick Start</a> ·
  <a href="#-benchmark">Benchmark</a> ·
  <a href="#-roadmap">Roadmap</a>
</p>

</div>

---

## ✨ Why `chorus-bot`?

Traditional chat bots cram **state management, tool orchestration, memory retrieval, and natural conversation** into a single chat loop. The result is predictable: long-running tools freeze replies, robotic *"Task started, please wait..."* messages ruin immersion, or naive fast/slow setups contradict themselves (*"I can't check live prices"* followed two seconds later by live price results).

`chorus-bot` separates the **Conductor** (`Silent Kernel`) from the **Voice** (`Talker`) through a single-writer event log, a bounded read-only state projection (`MindState`), and a sub-300ms **Step 0 Micro-Decision**:

| Challenge | Traditional Chat-Centric Bot | `chorus-bot` |
| :--- | :--- | :--- |
| **Long-Running Tasks & MCP** | Blocks the conversation loop until tools finish | Async `WorkerPool` with `AbortSignal` step-level preemption |
| **Fast/Slow Contradictions** | Front model denies capability before background finishes | **Step 0** aligns stance & background actions in `< 300ms` |
| **Persona & Immersion** | Robotic status updates (*"Searching now..."*) | Natural in-character banter (`BRIDGE`) & opportunistic `Spark` delivery |
| **Tool Bloat & Latency** | Dumps dozens of MCP JSON schemas into every turn | **Two-Tier Registry**: fast router sees 20-token cards; slow planner lazy-loads schemas |
| **Voice Barge-In** | Memory desyncs when users interrupt mid-sentence | Reconciles `EventLog` & memory sidecars using actual truncated spoken text |

---

## 🏛️ Architecture

`chorus-bot` enforces a strict **single authoritative writer** model backed by compile-time Monorepo package boundaries—the speech layer physically cannot import tool executors or mutate state.

```mermaid
flowchart TB
    User(("User · Text / Voice")) <--> GW["1. Channel Gateway<br/>(CLI live · Streaming TTS + Barge-in planned)"]

    GW -- "Inbound Event" --> Kernel

    subgraph Control["2. Authoritative Control Plane (@chorus-bot/kernel)"]
        direction LR
        Kernel["Silent Kernel<br/>(Single Writer)"] --> Step0["Step 0 Fast Router<br/>(150–300ms · Tier 1 Cards)"]
        Kernel --> Slow["Step 1..N Slow Orchestrator<br/>(Async · Tier 2 MCP Schemas)"]
    end

    subgraph Exec["3. Capabilities & Sidecars (@chorus-bot/capabilities + plugins/*)"]
        direction LR
        Reg["Two-Tier Capability Registry"]
        Pool["Worker Pool<br/>(MCP + AbortSignal Preemption)"]
        Side["Cognitive Sidecars<br/>(80ms Hot Prefetch + Async Memory)"]
    end

    subgraph Store["4. Source of Truth (@chorus-bot/store)"]
        direction LR
        EL[("EventLog<br/>(Append-Only SQLite WAL)")]
        MS[("MindState<br/>(Versioned Read-Only Projection)")]
        AS[("Artifact Store")]
    end

    subgraph Speech["5. Expression Layer (@chorus-bot/speech)"]
        direction LR
        Gate["Speech Gate<br/>(Deterministic · HOLD Fallback & Version Fence)"]
        Talker["Talker LLM<br/>(Pinned Persona KV Cache + Output Guard)"]
    end

    Step0 -. "Reads Tier 1" .-> Reg
    Slow --> Reg --> Pool
    Kernel <-- "80ms Concurrent Prefetch" --> Side
    Kernel --> EL & MS
    Pool -- "Compressed Projection / Sparks" --> Kernel
    Pool --> AS
    Kernel -- "StanceFrame + MindState" --> Gate --> Talker --> GW
    GW -- "Actual Spoken Text (Truncated on Barge-in)" --> Kernel
```

> [!TIP]
> **Static Persona + Dynamic Projection:** Your character sheet (`config/persona.md`) stays pinned at the top of `Talker`'s system prompt to maximize **KV Prompt Cache** hits, while `MindState` streams in as a compact, bounded read-only snapshot.

---

## 🎭 Three Speech Postures + Orthogonal Interrupt/Cancel Signals

Instead of leaking raw tool states to the user, `Step 0` emits a lightweight `StanceFrame` that tells `SpeechGate` and `Talker` exactly how to hold the stage. The `posture` field only decides **how to open this turn's reply**; background-task cancellation (`actionsToCancel`) and foreground speech interruption (`interruptCurrentSpeech`) are independent, orthogonal signals (see `docs/PREEMPT_SEMANTICS.md`):

| Posture | When It Triggers | `SpeechGate` & `Talker` Behavior |
| :--- | :--- | :--- |
| **`DIRECT`** | Casual banter, opinions, or hot-memory hits | Streams an immediate, unconstrained in-character reply. |
| **`HOLD`** | Fast lookups (`< 1.5s`, e.g., ticker or weather) | Stays briefly silent to answer in one crisp turn; **auto-downgrades to `BRIDGE`** if latency exceeds `holdTimeoutMs` (default `1800ms`). |
| **`BRIDGE`** | Web search, deep recall, or creative MCPs (`2–45s`) | Keeps the conversation flowing in-character while strictly forbidding capability denial (*"I can't search"*) or fabricated facts. |

When `interruptCurrentSpeech=true` (user cut in, cancelled, or pivoted), `SpeechGate` first circuit-breaks the active utterance and reconciles the truncated delivery, then dispatches whatever `posture` says — e.g., a mid-task revision is `interrupt=true` + `BRIDGE` + non-empty `actionsToCancel`, so stale workers are cancelled via `AbortSignal` without losing the new task's warm-up bridge.

---

## 📦 Monorepo Layout

Organized with **pnpm Workspaces + Turborepo** to lock architectural boundaries at compile time:

```text
chorus-bot/
├── config/                    # Hot-reloadable persona.md, models.yaml, capabilities.yaml
├── packages/
│   ├── contracts/             # @chorus-bot/contracts    — Shared TypeScript types & Zod schemas (zero internal deps)
│   ├── llm/                   # @chorus-bot/llm          — Model router: openai / openai_compatible / anthropic / gemini + structured output
│   ├── store/                 # @chorus-bot/store        — node:sqlite WAL EventLog, versioned MindState, ArtifactStore
│   ├── capabilities/          # @chorus-bot/capabilities — Two-tier registry, WorkerPool, MCP adapter (stdio / streamable_http / sse)
│   ├── kernel/                # @chorus-bot/kernel       — SilentKernel, Step0Router, SlowOrchestrator
│   └── speech/                # @chorus-bot/speech       — SpeechGate, Talker, OutputGuard (isolated from tools)
├── plugins/
│   ├── sidecar-memory/        # @chorus-bot/plugin-memory   — 80ms hot memory prefetch + async long-term extraction (SQLite)
│   ├── sidecar-emotion/       # @chorus-bot/plugin-emotion  — Mood & affinity state machine (wired into bot-cli)
│   └── trigger-scheduler/     # @chorus-bot/plugin-trigger  — Proactive reminders, idle ticks & one-shot/interval triggers
├── apps/
│   ├── bot-cli/               # Composition root & interactive CLI gateway (fully wired)
│   └── bot-voice/             # Phase 3 placeholder — gateway contract & integration notes only
├── tests/
│   ├── e2e/                   # Deterministic state-machine replay & E2E contract tests
│   └── benchmark/             # Real-conversation (QQ log) replay benchmark with live-LLM scoring
└── scripts/                   # Workspace checks (e.g. dependency boundary enforcement)
```

---

## 🚀 Quick Start

### Prerequisites

* **Node.js** `>= 22.0.0` (uses the built-in `node:sqlite` — no native deps)
* **pnpm** `12.x` (pinned via `packageManager: pnpm@12.18.0`)

### 1. Install & Verify Contracts

```bash
git clone https://github.com/your-org/chorus-bot.git
cd chorus-bot

pnpm install
pnpm typecheck
pnpm test           # Co-located unit tests across packages/* and plugins/*
pnpm test:e2e       # Deterministic E2E state-machine tests (HOLD fallback, interrupt/cancel, Spark, barge-in truncation)
pnpm test:all       # Unit + E2E + benchmark smoke tests
pnpm format         # Format JavaScript, TypeScript, CSS, JSON, and YAML with Biome
pnpm format:check   # Check formatting without writing changes
pnpm lint           # Run Biome's recommended lint rules + 600-line file limit
pnpm lint:fix       # Apply safe lint fixes
```

### 2. Configure Models & Persona

Set your model credentials as environment variables (see `.env.example`; keys are read from the environment only—never written to config, state, or logs. The CLI does not auto-load `.env` files, so `export`/`source` them yourself):

```bash
export CHORUS_LLM_API_KEY=...                              # required by the default profiles
export CHORUS_LLM_BASE_URL=https://api.openai.com/v1       # any OpenAI-compatible endpoint
```

`config/models.yaml` maps four workload profiles—`step0_fast`, `slow_planner`, `talker_chat`, `sidecar_extract`—to any mix of the built-in providers (`openai`, `openai_compatible`, `anthropic`, `gemini`). Edit `config/persona.md` with your character sheet, then launch the CLI gateway:

```bash
pnpm dev            # alias for: pnpm --filter @chorus-bot/bot-cli dev
```

Inside the CLI: type to chat, `/state` dumps the read-only `MindState`, `/events` shows the session's domain-event count, `/exit` quits. Optional env overrides: `CHORUS_CONFIG_DIR`, `CHORUS_DATA_DIR` (defaults to `data/`), `CHORUS_SESSION_ID`.

The data directory defaults to `./data` (gitignored): SQLite main database `chorus.db` (WAL; session list, domain event log, `MindState` snapshots and the artifact index), long-term memory database `memory.db`, and the `artifacts/` directory for large blobs. Session history, state versions, artifacts and long-term memories survive process restarts.

### 3. Web Debug Console (Optional)

Beyond the CLI, `apps/bot-web` offers a three-column debug workbench that exposes the kernel's internals (React + Tailwind + Vite frontend, `apps/bot-web-server` Hono + SSE backend, sharing the same `data/` directory as the CLI):

```bash
pnpm dev:web-server   # backend http://localhost:8973 (override via CHORUS_WEB_PORT)
pnpm dev:web          # frontend http://localhost:5173 (proxies /api; artifacts are served from /api/artifacts/:id)
```

The backend validates every profile in `config/models.yaml` at startup: a missing `apiKeyEnv` / `baseUrlEnv` environment variable aborts the process (no silent fallback to `OPENAI_API_KEY` or `https://api.openai.com/v1`). At runtime, saving `config/models.yaml` hot-reloads the routes (provider / model / endpoint / env-var names) without interrupting in-flight streams; a reload that fails validation keeps the previous routes and records the reason in `llm.reloadError` of `GET /api/health`. `POST /api/llm/reload` triggers a reload explicitly. Keys are read from the environment only at startup, so rotating a key still requires a restart. `GET /api/health` reports the provider / model / endpoint actually in effect per profile (variable names only, never key values). When Step 0 degrades or the Talker fails, the backend pushes an SSE `turn.error` event carrying the reason (including the upstream response body) so the workbench shows why a turn produced no reply.

- **Left rail**: debug-session switching, mounted MCP capability indicators, SSE connection status
- **Center stage**: streaming chat; the top bar shows the live `MindState` version and per-turn TTFT, and every bot reply carries micro-labels for posture / Step 0 / hot-memory prefetch latency
- **Right Kernel Inspector**: `[MindState]` / `[Workers]` / `[EventLog]` tabs; `StanceFrame` with a segmented latency bar, Active Workers (one-click `Abort` for running workers via the real `AbortSignal` preemption path; settled workers show elapsed time), the `MindState` projection, and a card-based `EventLog`. The header actions expand the panel, pop it out into its own window, or close it

**External MCP: pooled connections, fail-soft probing and hot reload.** Capabilities are attached over the standard MCP protocol (`config/capabilities.yaml`). `McpClientPool` reuses one handshaked connection plus its cached `tools/list` per `capId`, and stdio child `stderr` only goes to the diagnostics logger. Startup probes run concurrently: `enabled: false` → `DISABLED`; a missing `${ENV_VAR}` → `DEGRADED` (no network request, no child process); connection failure / timeout / empty `allowedTools` intersection → `DEGRADED`. Degraded capabilities are removed from the Tier 1 cards, `hasCapability()` returns `false`, and Step 0 receives an unavailable list so the Talker can honestly say the capability is temporarily unavailable instead of dispatching a doomed task—**no external MCP failure can block process startup**.

- `GET /api/health` adds `capabilities` (`HEALTHY / DEGRADED / DISABLED` counts and per-capability snapshots, variable names only); `GET /api/capabilities` returns every configured capability; `POST /api/capabilities/reload` re-reads the manifest and re-probes (a YAML or Zod failure returns `422` and keeps the previous configuration and connections).
- `POST /api/sessions/:id/messages` accepts `coalesceMs` (default `900`): `> 0` enqueues into the input coalescing window and returns `202 Accepted` immediately, merging a burst into one turn with a single Step 0; `= 0` keeps the synchronous `200 { turnId, stance }` path for debugging.
- `GET /api/stream` sends a `snapshot` frame (`{ stateVersion, mindState, workers, at }`) right after the first `heartbeat`, closing the race between connecting and fetching state; the frontend applies it idempotently by `stateVersion`.
- `POST /api/sessions/:id/barge-in` accepts `{ actualSpokenText }` for truncation reconciliation; `GET /api/artifacts/:id` validates the id against a safe charset and streams the raw bytes.
- The composition root owns a `1000ms` idle tick (`onIdleTick`) and a single `close()`: stop timers → cancel workers → close MCP child processes → close SQLite.

Dev preview: `http://localhost:5173/?fixture` renders the design-reference state (dev builds only, all actions are no-ops) for visual QA without an LLM key; the module is tree-shaken out of production builds.

### 4. Plug In a New MCP Capability

Registering an external MCP requires **zero changes** to `@chorus-bot/speech` or `@chorus-bot/kernel`—just declare a manifest entry in `config/capabilities.yaml` (supported transports: `mcp_stdio`, `mcp_streamable_http`, `mcp_sse`, plus `local_ts` for in-process executors):

```yaml
capabilities:
  - capId: creative_image_gen
    domain: Visual Creation
    # Tier 1: Compact card seen by Step 0 Fast Router (~20 tokens)
    summaryForRouter: Generate or edit illustrations and cover art from conversation themes
    latencyTier: LONG
    defaultPosture: BRIDGE
    holdFallbackMs: 0        # HOLD auto-downgrade budget (schema default: 1800)
    enabled: true            # false → DISABLED at startup, no connection is opened
    # Tier 2: Lazy-loaded by SlowOrchestrator & WorkerPool only when spawned
    transport:
      type: mcp_stdio
      command: npx
      args: ["-y", "@gongrzhe/image-gen-server"]
      env:
        REPLICATE_API_TOKEN: "${REPLICATE_API_TOKEN}"   # placeholders only, never values
      allowedTools: ["generate_image"]                  # allowlist trims the exposed surface
    executionPolicy:
      timeoutMs: 60000
      probeTimeoutMs: 12000   # per-capability probe budget (default: 8000 HTTP / 12000 stdio)
      cancellable: true
      maxRetries: 0
      stepCheckpoint: false
    projectionRule:
      targetSlot: pending_sparks
      maxSummaryChars: 120   # hard per-clue character cap (default 300, ends with …（已截断）)
      maxFactsRetained: 5    # MindState ring size (default 5)
      storeArtifact: true
      passthroughFields: []
```

When generation finishes in the background, the artifact is stored (`data/artifacts/<artifact_id>.<ext>`) and queued as a `SparkItem` carrying only the short `/api/artifacts/<id>` URL—woven naturally into the next reply or shared gently during a conversational pause. Base64 payloads and data URLs are decoded and persisted by `DefaultResultProjector` + WorkerPool and never reach the event log, SSE or `MindState`.

The bundled `config/capabilities.yaml` wires three mature community MCP servers: `realtime_search` (Tavily official remote MCP, needs `TAVILY_API_KEY`), `web_fetch` (`uvx mcp-server-fetch`, no key) and `creative_image_gen` (`@gongrzhe/image-gen-server`, needs `REPLICATE_API_TOKEN`); the optional `browser_inspect` (Microsoft Playwright MCP) ships with `enabled: false`.

---

## 📊 Benchmark

`tests/benchmark/` replays **real (anonymized) QQ group conversations** through the production kernel with original inter-message timing—not a static QA set. It ships with a golden set of 50 segments (22 real + 28 synthetic) covering `burst / intent / preempt / memory / idle / noise`, deterministic red-line checks (stale worker leaks, capability denials, mechanical status replies, Spark double-delivery, memory pollution), and speed/control/experience metrics with Markdown + JSON reports.

Two scoring modes keep the metrics honest:

| Mode | What runs | Use it for |
| :--- | :--- | :--- |
| `annotated` (default) | Real router/talker/kernel, LLM outputs replaced by golden labels | Validate the state machine, timeline, cancellation, HOLD, Spark & memory plumbing |
| `live` | Real models run Step 0 / Talker / memory extraction (controlled or real MCP workers) | Measure actual prompt/model routing & expression quality |

```bash
pnpm benchmark:replay                                        # V0 baseline, no external calls
pnpm benchmark:replay -- --category burst --limit 3          # debug a slice
pnpm benchmark:replay -- --llm live --model deepseek-flash \ # real-model scoring (consumes API)
  --base-url https://api.deepseek.com/v1 --report-dir tests/benchmark/reports/live-v0
pnpm benchmark:prepare -- --input live=tests/benchmark/raw/live/conversations   # rebuild golden set from raw logs
pnpm benchmark:review                                        # human label-review sheet workflow
pnpm test:benchmark                                          # benchmark's own unit/smoke tests
```

See [`tests/benchmark/README.md`](./tests/benchmark/README.md) for the golden-set format, red-line definitions, metric baselines, and the label-review workflow.

---

## 🗺️ Roadmap

- [x] **Architecture & Contracts** — Five-layer boundaries, Zod schemas, `StanceFrame` & two-tier registry spec
- [x] **Phase 1: Deterministic Core MVP** — `node:sqlite` WAL EventLog & in-memory stores, `SilentKernel`, `SpeechGate`, CLI app & E2E suite (`HOLD` fallback, interrupt-driven cancellation, Spark queue, barge-in truncation)
- [x] **Phase 2: Real Models, MCP & Memory** — `@chorus-bot/llm` providers (OpenAI / OpenAI-compatible / Anthropic / Gemini) with cacheable persona prefix, MCP workers (`stdio` / `streamable_http` / `sse`), `sidecar-memory` with 80ms hot prefetch + SQLite long-term store, real-conversation benchmark with live-LLM scoring
- [ ] **Phase 3: Real-Time Voice & Proactivity** — `sidecar-emotion` & `trigger-scheduler` are implemented; streaming sentence-chunked TTS + VAD barge-in gateway (`apps/bot-voice`) is still a design placeholder

---

## 🤝 Contributing & License

Contributions, architecture discussions, and custom sidecar plugins are warmly welcome. Please run `pnpm check:deps && pnpm format:check && pnpm lint && pnpm build && pnpm typecheck && pnpm test:all` (the same gates as CI) before opening a PR.

Released under the [MIT License](./LICENSE).
