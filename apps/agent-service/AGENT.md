Kidbot Agent Service (OpenAI client SDK)

The deployed service denies legacy generation and public asset delivery. The family runtime uses a private job capability and fresh control-store checks for each provider stage, retry, asset, commit and delivery. A service token alone cannot admit work. Exercise this through the hermetic family integration and browser tests in the MCP package. Real processor approval and installation are external release gates.

TL;DR

Language: TypeScript (Node 20+)

Frameworks: Express, OpenAI client SDK, Zod. Realtime/Agents SDK integration is deferred from the supervised beta.

Port: 4505

Security: API key, input/output moderation, age-band tone control

Consumers: MCP server tools over HTTP (/voice, /story-panels, /coloring-outline, /science-sim)

Architecture
ChatGPT UI (Apps SDK iframe)
        │  window.openai.callTool(...)
        ▼
MCP Server (tools)
        │  POST http://agent:4505/...
        ▼
Agent Service (this)
   ├─ guardrails.ts   (moderation, prompts, age bands)
   ├─ agents/
   │   ├─ storyAgent.ts
   │   ├─ imageAgent.ts
   │   └─ experimentAgent.ts
   └─ index.ts        (Express, routing, validation, tracing)


Design goals

All inputs/outputs pass through moderation.

Agents produce structured, age-appropriate content.

Idempotent, stateless endpoints (session state in UI/MCP).

Env (apps/agent-service/.env)
OPENAI_API_KEY=sk-...
AGENT_SERVICE_TOKEN=<generate with: openssl rand -base64 48>
PORT=4505
LOG_LEVEL=info
DEFAULT_AGE_BAND=7-9

Endpoints

POST /voice → { text, persona, ageBand } → { blocked, persona, text, ssml }

POST /story-panels → { theme, panels, ageBand } → { blocked, theme, panels[] }

POST /coloring-outline → { scene, style? } → { blocked, svg }

POST /science-sim → { topic, ageBand } → { blocked, title, objective, materials[], steps[], prediction{...}, explanation, supervision }

Validation

Zod schemas per route; on error 400.

Errors & Rate Limits

400/401/429/500 with correlationId.

Secured mode requires Authorization: Bearer <AGENT_SERVICE_TOKEN> and x-kidbot-startup-posture: secured.

Suggested limits: voice 60/m, story 20/m, coloring 15/m, science 20/m.

Testing (manual)

curl examples for each route; ensure ≤100 words for voice, panels 2–6, valid SVG, safe experiments.

Roadmap

The canonical release scope and evidence checklist is docs/v1-acceptance.md at the repository root. The version ordering below is historical; it does not indicate completion.

v0.1 MVP (stubs OK)

v0.2 image gen thumbnails

v0.3 Realtime voice agent

v0.4 Parent dashboard

v1.0 achievements/scrapbook

Safety checklist

Age-band audits, red-team prompts blocked, SVG strokes-only, supervision notes, no PII in logs, rate limits, 5xx alarms.

Deliverables

All files created with working dev scripts.

Tools call the agent service and handle moderation gracefully.

Web widget renders the four tabs and basic flows (voice/comics/coloring/science).

Print a short summary and next-step TODOs (Realtime voice + image gen).
