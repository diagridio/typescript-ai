# Vercel AI SDK examples

Runnable examples for `@diagrid/agent-vercel-ai`. See
[`../README.md`](../README.md) for the two ways to run an example (local Dapr or
Diagrid Catalyst) and the shared prerequisites.

With no model configured these use a scripted model, so they run without a key.
Set `OPENAI_API_KEY` for OpenAI, or `OLLAMA_ENDPOINT` for a local model.

| Script           | What it shows                                                    |
| ---------------- | ---------------------------------------------------------------- |
| `simple`         | One agent turn: a model call, a tool call, then the answer       |
| `crash-recovery` | Kill the process mid-turn, restart it, and watch the turn resume |

## Run

Local Dapr:

```bash
dapr run --app-id vercel-simple --resources-path ./resources -- pnpm simple
```

Diagrid Catalyst:

```bash
diagrid dev run --app-id vercel-simple -- pnpm simple
```

## Crash recovery

Run it twice. Clear the state file first.

```bash
rm -f "${TMPDIR:-/tmp}/diagrid-vercel-ai-crash-state.json"
diagrid dev run --app-id vercel-crash -- pnpm crash-recovery
diagrid dev run --app-id vercel-crash -- pnpm crash-recovery
```

Run 1 exits inside the second model call. Run 2 resumes the same workflow
instance, and prints `OK` when the tool ran exactly once across both runs. The
instance shows in the Catalyst workflow view as
`dapr.vercelai.CrashDemoAgent.workflow`.
