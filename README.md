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
    User(("User · Text / Voice")) <--> GW["1. Channel Gateway<br/>(CLI / Streaming TTS + Barge-in)"]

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

## 🎭 Four Speech Postures

Instead of leaking raw tool states to the user, `Step 0` emits a lightweight `StanceFrame` that tells `SpeechGate` and `Talker` exactly how to hold the stage:

| Posture | When It Triggers | `SpeechGate` & `Talker` Behavior |
| :--- | :--- | :--- |
| **`DIRECT`** | Casual banter, opinions, or hot-memory hits | Streams an immediate, unconstrained in-character reply. |
| **`HOLD`** | Fast lookups (`< 1.5s`, e.g., ticker or weather) | Stays briefly silent to answer in one crisp turn; **auto-downgrades to `BRIDGE`** if latency exceeds `holdTimeoutMs` (default `1800ms`). |
| **`BRIDGE`** | Web search, deep recall, or creative MCPs (`2–45s`) | Keeps the conversation flowing in-character while strictly forbidding capability denial (*"I can't search"*) or fabricated facts. |
| **`PREEMPT`** | User interrupts, pivots, or cancels mid-task | Aborts active TTS/text streams and cancels stale workers via `AbortSignal` so outdated results never pollute `MindState`. |

---

## 📦 Monorepo Layout

Organized with **pnpm Workspaces + Turborepo** to lock architectural boundaries at compile time:

```text
chorus-bot/
├── config/                    # Hot-reloadable persona.md, models.yaml, capabilities.yaml
├── packages/
│   ├── contracts/             # @chorus-bot/contracts    — Shared TypeScript types & Zod schemas (zero internal deps)
│   ├── llm/                   # @chorus-bot/llm          — Unified model router with Prompt Cache & structured output
│   ├── store/                 # @chorus-bot/store        — SQLite WAL EventLog, versioned MindState, ArtifactStore
│   ├── capabilities/          # @chorus-bot/capabilities — Two-tier registry, WorkerPool, MCP adapters
│   ├── kernel/                # @chorus-bot/kernel       — SilentKernel, Step0Router, SlowOrchestrator
│   └── speech/                # @chorus-bot/speech       — SpeechGate, Talker, OutputGuard (isolated from tools)
├── plugins/
│   ├── sidecar-memory/        # 80ms hot memory prefetch + async long-term extraction
│   ├── sidecar-emotion/       # Mood & affinity state machine (extensible)
│   └── trigger-scheduler/     # Proactive reminders, idle ticks & webhooks
├── apps/
│   ├── bot-cli/               # Composition root & interactive CLI gateway
│   └── bot-voice/             # Streaming sentence TTS & VAD barge-in gateway
└── tests/e2e/                 # Deterministic state-machine replay & E2E contract tests
```

---

## 🚀 Quick Start

### Prerequisites

* **Node.js** `>= 22.0.0`
* **pnpm** `>= 9.x`

### 1. Install & Verify Contracts

```bash
git clone [https://github.com/your-org/chorus-bot.git](https://github.com/your-org/chorus-bot.git)
cd chorus-bot

pnpm install
pnpm typecheck
pnpm test           # Co-located unit tests across packages/*
pnpm test:e2e       # Root-level deterministic E2E state-machine tests
```

### 2. Configure Persona & Models

Edit `config/persona.md` with your character sheet and configure model profiles (`step0_fast`, `slow_planner`, `talker_chat`) in `config/models.yaml`, then launch the CLI gateway:

```bash
pnpm --filter @chorus-bot/bot-cli dev
```

### 3. Plug In a New MCP Capability

Registering an external MCP requires **zero changes** to `@chorus-bot/speech` or `@chorus-bot/kernel`—just declare a manifest entry in `config/capabilities.yaml`:

```yaml
capabilities:
  - capId: creative_image_gen
    domain: Visual Creation
    # Tier 1: Compact card seen by Step 0 Fast Router (~20 tokens)
    summaryForRouter: Generate or edit illustrations and cover art from conversation themes
    latencyTier: LONG
    defaultPosture: BRIDGE
    # Tier 2: Lazy-loaded by SlowOrchestrator & WorkerPool only when spawned
    transport:
      type: mcp_stdio
      command: npx
      args: ["-y", "@mcp/image-studio"]
      allowedTools: ["generate_image", "inpaint_image"]
    executionPolicy:
      timeoutMs: 45000
      cancellable: true
      stepCheckpoint: true
    projectionRule:
      targetSlot: pending_sparks
      storeArtifact: true
```

When generation finishes in the background, the artifact is stored and queued as a `SparkItem`—woven naturally into the next reply or shared gently during a conversational pause.

---

## 🗺️ Roadmap

- [x] **Architecture & Contracts** — Five-layer boundaries, Zod schemas, `StanceFrame` & two-tier registry spec
- [ ] **Phase 1: Deterministic Core MVP** — In-memory/SQLite stores, `SilentKernel`, `SpeechGate`, CLI app & mocked E2E suite (`HOLD` fallback, `PREEMPT` cancellation, barge-in truncation)
- [ ] **Phase 2: Real Models, MCP & Memory** — `@chorus-bot/llm` adapters with KV Prefix Cache, MCP search/creative workers, `sidecar-memory` with 80ms hot prefetch
- [ ] **Phase 3: Real-Time Voice & Proactivity** — Streaming sentence-chunked TTS, VAD barge-in gateway (`apps/bot-voice`), `sidecar-emotion` & proactive triggers

---

## 🤝 Contributing & License

Contributions, architecture discussions, and custom sidecar plugins are warmly welcome. Check out [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) before opening a PR.

Released under the [MIT License](./LICENSE).