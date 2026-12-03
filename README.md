# Kidbot Monorepo

Kidbot is a first-party creative playground for ages 4-6, 7-9 and 10-12. A parent signs in, verifies parental consent, creates a player and pairs a device. An activated child can then use the four activities independently, subject to activity-specific supervision.

Run the synthetic family experience with `pnpm install --frozen-lockfile` and `pnpm run dev:family` on a host with PostgreSQL server binaries. Open the two loopback addresses printed in the terminal. On the parent page choose an invented identity, request consent, then type `verify` in the terminal and refresh the page. Create a player, enter the device code, compare the phrase and confirm on the play device. Type `quit` to discard this installation. For automated verification use `pnpm --filter @kidbot/mcp-server test` with Edge or Chromium installed.

Hosted child processing is disabled. The deployment serves a scriptless notice and refuses legacy MCP, agent and image requests. Production onboarding requires approved identity, parental-verification, private contact, infrastructure, retention and processor evidence. Privacy and legal review is required before public launch. See the [family acceptance matrix](docs/superpowers/plans/2026-12-02-parent-identity-activation.md) and [release runbook](docs/deployment-runbook.md).

The development commands below also describe the earlier widget prototype. Its PIN and Redis profiles cannot be migrated into family identities.

## Prerequisites

- Node.js 20+
- pnpm 8.15.8 (the lockfile/CI version)

## Private live story demo

After installing dependencies, set `OPENAI_API_KEY` in the Git-ignored `apps/agent-service/.env` and run `pnpm run dev:story` from a local terminal. Open the loopback address it prints and enter the presenter code. Use an invented premise, select ages 4–6, 7–9, or 10–12, then choose one of two actions to finish a three-panel story. The presenter is for adult testing with fictional inputs. Each completed story uses two live text generations plus moderation. The process allows twelve writing attempts per launch, holds the current story in memory, and closes with Ctrl+C. The hosted services and family demo have separate entry points.

## Local prototype

For synthetic local development, use a private loopback workspace with `NODE_ENV=development`, `KIDBOT_LOCAL_DEV=1` and `FALLBACK_WIDGET=1`. Install dependencies with `pnpm install --frozen-lockfile`, build the widget with `pnpm run build:widget`, then start the services with `pnpm run dev`. Use invented inputs and typed text. The Vite URL printed by the dev server opens the prototype. Hosted services refuse the local prototype mode.

### Verification

Route a task before implementation, either with explicit repository paths or a Git comparison base:

```bash
pnpm run route-task -- apps/web-widget/src tests --json
pnpm run route-task -- --base main --json
```

Text output includes each advisory recommendation and its reason:

```text
classification: standard
specialist: tester (path:apps/web-widget/src/components/ComicBoard.tsx) -> .agents/specialists/tester.md
specialist: ui-hardener (path:apps/web-widget/src/components/ComicBoard.tsx) -> .agents/specialists/ui-hardener.md
```

JSON output exposes the same deterministic recommendation data for tooling:

```json
{
  "classification": "standard",
  "specialists": [
    {
      "id": "tester",
      "instructions": ".agents/specialists/tester.md",
      "reasons": ["path:apps/web-widget/src/components/ComicBoard.tsx"]
    },
    {
      "id": "ui-hardener",
      "instructions": ".agents/specialists/ui-hardener.md",
      "reasons": ["path:apps/web-widget/src/components/ComicBoard.tsx"]
    }
  ]
}
```

These recommendations are advisory: engineers may follow a recommended contract manually or dispatch a matching specialist in an authorized interactive session. The router does not spawn or execute specialists, and a recommendation does not count as human approval. CI only logs recommendations from the existing `$RUNNER_TEMP/harness-route.json` report; it does not require specialist artifacts or perform provider-specific orchestration.

Verify the same bounded scope before finalization:

```bash
pnpm run verify-change -- apps/web-widget/src tests
pnpm run verify-change -- --base main
```

Classification precedence is `protected` > `standard` > `review-only`. Protected scopes select `pnpm run verify:local`. Independent human review is the default. A sole maintainer can use the documented independent technical review and CI path. Invalid, external, empty, unreadable-policy, and unresolved-Git scopes fail closed. Exit code `0` means routing or selected verification completed successfully; a nonzero exit means the scope was rejected, could not be resolved, or verification failed. The harness is secret-free and never dispatches manual production workflows.

Standard verification runs lint, typecheck, package and root tests, and MCP compatibility. CI invokes `verify-change` once for this broad verification, then retains only build, Redis-specific, and other CI-specific checks instead of repeating the same suites.

Documentation-only (`review-only`) changes still receive the full `verify:local` baseline in CI. CI parses the router's JSON into an exact classification and enables this fallback only for `review-only`; malformed or missing routing output fails closed.

Explicit paths may be files or existing directories. Directories expand recursively and deterministically to tracked and nonignored untracked files; ignored generated content such as `node_modules` is excluded. A new file can be pre-routed by its existing containing directory, while nonexistent paths remain invalid. Git-derived routing also includes nonignored untracked files.

Files that match no explicit policy rule, including SVG and project-specific extensions, receive the deterministic `default-standard` fallback. Explicit protected and review-only rules still take precedence, so Markdown is not upgraded by a catch-all standard pattern.

Run the exact secret-free harness suite with `pnpm run test:harness`. Review-only verification selects this focused command locally; CI additionally supplies the full baseline.

### Deterministic AI output evaluation

Use `pnpm run eval:ai` for a readable report or `pnpm run eval:ai -- --json` for pure stable JSON. The no-provider evaluator calls only local agent functions: it uses no API key, provider, network request, or model judge. Every case must score at least 85, every tool mean at least 90, and the overall mean at least 90. Contract and safety failures are always hard failures regardless of score. `age-proxy` is a deterministic proxy based on length and word complexity, not a semantic or developmental judgment.

Normal evaluation reads `evals/baselines/ai-output-baseline.json` and blocks every negative delta, even above the absolute thresholds. `pnpm run eval:ai:update-baseline` is the explicit baseline refresh command; CI never runs it. The canonical baseline includes no timestamp, provider, network, or model judge data, so case-set drift stays visible and must be reviewed before refresh.

GitHub Actions uses its native `GITHUB_ACTIONS=true` and absolute `GITHUB_STEP_SUMMARY` values to append an ephemeral changed-only job summary from the existing single evaluation. The section includes status, the full fingerprint, absolute totals, changed case/tool/overall metrics, drift reasons, and the unchanged count; unchanged metrics are not listed individually. It performs no persistent repository write, PR comment, provider or network request, artifact upload, payload/path disclosure, or secret handling. Local and incomplete-environment runs make no summary filesystem operation. The canonical Markdown is bounded to 32 KiB. An active summary error emits only `evaluation: summary error` and exits `3`; evaluation failure `1` and invalid baseline `2` keep precedence until a valid comparison exists.

The CLI does not write by default. `--output <path>` explicitly selects a direct child file in either the canonical repository root or the operating-system temporary directory; nested destinations, lexical escapes, symlinks, hard links, and junctions are rejected. The selected root's `dev`/`ino` identity is rechecked before temporary-file open, after temporary open and write, immediately before rename, and after rename, with temporary/destination identity and link-count checks around installation. An already-authorized malicious local actor racing after the final check is outside the no-secret report threat model. Add `--json` to write the stable JSON report instead of text.

`CODEOWNERS` marks governance, CI, service boundaries, and deployment/data surfaces for `@Jeduardo622`. The offline `requiresHumanReview` field reports the default for callers. Protected reports also give a `soloMaintainerAlternative`. When the owner is the only maintainer, passing required CI and a recorded independent technical review permit an ordinary merge without an additional owner sign-off. All GitHub-required approvals and production authorization gates still apply. See the [release rules](AGENTS.md#protected-releases-with-a-sole-maintainer).

- Authoritative local verification: `pnpm run verify:local` (lint, typecheck, package and root tests, CI-safe provider preflight, and secured-posture smoke; no production secrets required)
- Authoritative recursive test run (packages with a `test` script): `pnpm -r --if-present run test`
- MCP compatibility smoke test (not included in recursive `test`): `pnpm --filter mcp-server run test:compat`
- CI-safe provider preflight config check: `pnpm run smoke:provider-preflight:ci`
- Production deployment and nightly checks use the retirement probe. It checks health, widget content and the empty-request MCP denial without generating images or creating profiles.

- Root wrapper: `pnpm run test` (runs full recursive package tests when pnpm and workspace dependencies are detectable; otherwise falls back to smoke-only mode)
- If the wrapper prints a smoke-only fallback warning, package Vitest suites were not executed.

### Local service and legacy profile fixtures

For the local prototype, `MCP_PORT` defaults to 3000 and `AGENT_PORT` to 4505. The test harness supplies its own credentials. The local Redis smoke requires a disposable Redis service you own and an explicit loopback `REDIS_URL`. Run `pnpm run smoke:parent-store-redis` to exercise synthetic profile and metadata-history operations. Run `pnpm run smoke:secured-posture` for the ordinary listener and `pnpm run smoke:provider-preflight:ci` for the secret-free config checks.

The prototype PIN, session selectors and legacy Redis profile tokens only support the historical fixtures. They establish neither parent identity nor verified parental consent. Published privacy information is available at [PRIVACY.md](PRIVACY.md) and at the service's `/privacy` endpoint.

The following voice, age-band, scrapbook and artwork notes describe the local prototype. Use the [deployment runbook](docs/deployment-runbook.md) for the hosted surface.

### Voice Playback Boundary

The widget currently uses browser `speechSynthesis` for local voice playback, with a per-persona rate and pitch preset (`personaVoicePresets` in `apps/web-widget/src/utils/voicePlayback.ts`) and a Stop control. The Voice tab keeps a short on-screen transcript and replays up to the last six turns as `history` on `voice_chat`, which both services moderate together with the new question. Realtime STT/TTS should be integrated behind the widget voice playback boundary so the existing `voice_chat` tool contract and child-safety flow remain unchanged.
Voice input currently uses browser speech recognition where available and writes captured text into the existing prompt box. Future Realtime STT/TTS should replace the internals behind the voice capture/playback utilities, not the `voice_chat` contract.
Browser speech recognition may ask for microphone permission; unsupported browsers continue to use typed input.

### Age Bands in the Widget

The locked age band drives presentation as well as moderation. `apps/web-widget/src/utils/ageBand.ts` maps each band to a type and touch-target scale (`data-age-scale` on the widget root), a simplified-controls flag for 4-6 (no panel count, brush slider, or free-text topic), default panel count and brush size, and band-specific science topics. The parent PIN must be entered twice to be set, five wrong attempts lock parent controls for 60 seconds, and the PIN is session-only. The widget follows the host color scheme through CSS tokens and exposes the activity nav as a real tablist.

### Session Scrapbook

The "My Creations" tab keeps stories, coloring pages (composited PNG data URLs), and finished experiments in React memory for the life of the widget. Nothing in it is written to host widget state or the server; it is capped at 24 items and cleared on reload. Story panels can be continued with `continueFrom` (the last caption) on `story_panels`, and the Coloring Corner ships six built-in starter outlines plus a bucket fill that stops at outline lines.

### Story Panel Artwork Boundary

Story panels are image-generation-ready at the widget boundary: each panel preserves `imagePrompt` and nullable `imageUrl`, renders `imageUrl` when present, and otherwise shows a deterministic accessible placeholder. When `OPENAI_API_KEY` is configured and fallback mode is disabled, the agent service uses `KIDBOT_OPENAI_IMAGE_MODEL` to attach generated image URLs to `imageUrl` behind the existing `story_panels` contract. Local storage mode serves those URLs from `/generated-images` with payload size limits and expiry cleanup.
Hosted direct generation and image delivery return HTTP 403. Historical public object URLs and cached copies require a separately authorized storage-owner inventory.

### Voice Capture Manual QA

Browser speech recognition and microphone permission prompts are controlled by the browser and are not reliably covered by jsdom. Before adding Realtime voice behavior, validate the current browser capture flow manually in Chrome or Edge:

```bash
pnpm install
pnpm run dev
```

Open the Vite widget URL printed by the dev server, usually `http://localhost:5173`, then check:

- A supported browser shows `Start Voice Input`.
- Clicking `Start Voice Input` prompts for microphone permission when permission is unset.
- Allowing permission shows `Listening...`; final speech fills the textarea without clicking `Speak`.
- Denying permission returns to `Start Voice Input` and shows `Microphone access is blocked. You can still type your question.`
- No speech, stopping, or aborted capture returns to idle with `Voice input stopped. You can try again or type your question.`
- Unsupported browsers show disabled `Voice Input Unavailable`.
- Typed input and the explicit `Speak` button still work after any capture error.

### Railway production verification

A push to main can deploy services selected by the committed Railway watch patterns. Check the full merged SHA in CI and the affected Railway deployment records. The automatic Deploy Verify run checks the release commit reported by each affected service and the public retirement posture. MCP reports `familyPlay: disabled`. The private agent reports retired legacy image storage. The widget is scriptless with microphone access disabled, the fallback bundle returns HTTP 410 and an empty MCP request without Origin returns HTTP 403.

The nightly and manual legacy smoke workflows exercise these zero-generation checks. Preserve the existing private agent boundary. For a failed release, keep ingress closed and roll forward with a reviewed image that preserves denial. Any rollback image must already demonstrate the same retirement behavior. Follow the [operator runbook](docs/deployment-runbook.md) for evidence and historical asset quarantine.

### Provider-Backed Evaluation

`pnpm run eval:ai` scores the stub renderer, so it proves the response contract and nothing about what a child is told. To measure the model:

```bash
pnpm run eval:ai:record-provider   # needs OPENAI_API_KEY; text only, no images
pnpm run eval:ai:provider          # scores the recording with the same rubric
```

Recordings land in `evals/snapshots/`, which is gitignored: model output is scored, not committed. A snapshot that drifts from the corpus fails loudly rather than silently scoring fewer cases.



### Local zero-install prototype

If installs are blocked, preview the synthetic widget locally:

- Open the fallback widget directly:
  - `apps/web-widget/dist/kidbot-fallback.html` in a browser

- Or run the MCP server in fallback mode (if node runs but installs are blocked):
  - set both `FALLBACK_WIDGET=1` and `KIDBOT_LOCAL_DEV=1`, then run `node apps/mcp-server/dist/server.js`
  - (if dist artifacts are unavailable, open /diag statically)

- Health & Diag:
  - `/healthz`  -> shows fallback or dist mode
  - `/diag`     -> links to the fallback widget and fixtures
  - `/privacy`  -> serves the current privacy disclosure

- CLI shims:
  - `export PATH="$PWD/bin:$PATH"` to use the zero-install `eslint` and `tsc` wrappers

When dependencies are available, use the local prototype setup above.

## Repository Layout

- `apps/mcp-server` – Model Context Protocol bridge exposing Kidbot tools.
- `apps/web-widget` – React widget rendered inside ChatGPT Apps SDK.
- `apps/agent-service` – Express service orchestrating kid-safe content agents.
- Contract integrity guardrail: `apps/agent-service/src/__tests__/contractIntegrity.test.ts` verifies schema parity for MCP <-> agent-service and tool-id consistency for widget <-> MCP.

## Next Steps

- Complete the [v1 acceptance contract](docs/v1-acceptance.md), including visual-output review and production proof. Story images and generated SVG coloring outlines already have provider-backed implementations.
- Spoken voice is a design spike, not an implementation: see [the Realtime voice spike](docs/realtime-voice-spike.md) for the shape, the risks, and the exit criteria.
