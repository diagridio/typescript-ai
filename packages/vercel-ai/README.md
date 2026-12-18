# @diagrid/agent-vercel-ai

Durable execution of [Vercel AI SDK](https://ai-sdk.dev) agents on
[Dapr Workflows](https://docs.dapr.io/developing-applications/building-blocks/workflow/).

Each agent turn runs as a Dapr workflow. Each model call and each tool call is
an activity, so a process that dies mid-turn resumes from the last completed
step instead of paying for the model and tool calls again.

## Status

**Prototype.** The package is marked `private` and is not in the release
workflow. It is verified by unit tests that drive the real `generateText`
against a mock model and replay a crashed turn; the live-sidecar check is
`examples/vercel-ai/crash-recovery.ts`.

| Area                                 | State                                             |
| ------------------------------------ | ------------------------------------------------- |
| Runner lifecycle and workflow naming | works                                             |
| Durable agent loop                   | works: model call, then tool activities, repeat   |
| Model bridge                         | works: one `generateText` step per iteration      |
| Tool bridge                          | works: one checkpointed activity per tool call    |
| Crash recovery                       | works: completed steps are replayed, not re-run   |
| `ToolLoopAgent` as input             | works: its settings are read back                 |
| Registry metadata (`getMetadata()`)  | built, but nothing publishes it yet               |
| Streaming (`streamText`)             | not supported: a turn returns when it is complete |
| AI SDK 6 and 7.0                     | not supported: peer range is `>=7.1.1 <8`         |
| Tool `context` and approval flows    | not supported: tools run with an empty context    |
| Durable-execution provider interface | does not exist in the AI SDK; see below           |

## How it relates to the AI SDK

The AI SDK has no single plug-in point for durable execution. It has two
extension points, and this adapter uses neither:

- A **wrapper** around the public agent surface, which is what
  `ai-sdk-azure-durable-task` does. This adapter is a wrapper too, but it owns
  the loop: it calls `generateText` once per step and runs the tools itself, so
  every step is a Dapr activity.
- The **Workflow DevKit `World` interface** (`vercel/workflow`), a versioned
  contract for storage, queue and streaming. That is a larger build and a later
  option.

If Vercel opens a provider interface later, this adapter's loop moves behind it.

### Which adapter to pick

Mastra agents already use `@ai-sdk/*` models, so both adapters can drive the
same provider. Use `@diagrid/agent-mastra` if you build agents with Mastra. Use
this package if you call the AI SDK directly, with `generateText` or
`ToolLoopAgent`.

## Install

```bash
pnpm add @diagrid/agent-vercel-ai ai
```

`ai` is a **peer** dependency: your application owns its version.

- Node.js 22.13 or later
- `ai` 7.1.1 or later. Earlier releases lack the `ToolLoopAgent.settings`
  getter, and AI SDK 6 does not export the `Instructions` type.

## Usage

```ts
import { openai } from '@ai-sdk/openai';
import { tool } from 'ai';
import { z } from 'zod';
import { DaprWorkflowAgentRunner } from '@diagrid/agent-vercel-ai';

const runner = new DaprWorkflowAgentRunner({
  name: 'order-agent',
  agent: {
    model: openai('gpt-4o-mini'),
    instructions: 'You look up order statuses.',
    tools: {
      lookupOrder: tool({
        description: 'Look up the status of an order by its id.',
        inputSchema: z.object({ orderId: z.string() }),
        execute: ({ orderId }) =>
          Promise.resolve({ orderId, status: 'shipped' }),
      }),
    },
  },
  maxIterations: 10,
});

await runner.start();

const result = await runner.invoke({
  prompt: 'What is the status of order A-1234?',
  threadId: 'thread-123',
});

console.log(result.text, result.status, result.iterations);

await runner.shutdown();
```

A `ToolLoopAgent` works as the `agent`: the adapter reads its settings back and
drives the loop itself. The agent's own `stopWhen`, `prepareStep` and step
callbacks are not used, because the workflow owns the loop.

Prefer `runner.schedule(...)` when the caller should not block. It returns the
workflow instance id.

## Resuming after a crash

Pin the instance id when scheduling, and attach to it after a restart:

```ts
import type { DaprWorkflowAgentRunner } from '@diagrid/agent-vercel-ai';

declare const runner: DaprWorkflowAgentRunner;

// First process
await runner.invoke(
  { prompt: 'What is the status of order A-1234?', threadId: 'thread-123' },
  { workflowId: 'order-A-1234' }
);

// After a restart: start() the runner, then attach. Do not schedule again.
const result = await runner.waitFor('order-A-1234');
```

Dapr keeps an interrupted instance active and redelivers its pending work when a
worker reconnects, so the restarted process only has to start and wait.

Activities run **at least once**. A crash between a model call returning and
Dapr recording it re-runs that call, so the model can be billed twice for that
one step. Completed steps are not repeated.

## Running on Catalyst

```bash
diagrid project create my-project --deploy-managed-kv --deploy-managed-pubsub --enable-managed-workflow --use
diagrid dev run --app-id order-agent -- node agent.js
```

The workflow shows in the Catalyst workflow view as
`dapr.vercelai.OrderAgent.workflow`. See `examples/vercel-ai` for the runnable
crash-and-resume demo.

## Module layout

| File          | Role                                                                   |
| ------------- | ---------------------------------------------------------------------- |
| `bridge.ts`   | Drives `generateText` one step at a time: the only file that calls it  |
| `mapper.ts`   | `VercelAiAgentMapper`: the `BaseAgentMapper` implementation            |
| `runner.ts`   | Public entrypoint: `DaprWorkflowAgentRunner`, lifecycle and invocation |
| `settings.ts` | What counts as an agent, and which call options are forwarded          |
| `version.ts`  | Version marker, stamped by the release workflow                        |

The durable loop, its retry behaviour and its I/O schemas live in
`@diagrid/agent-core`, shared with every adapter.

## Why the tools have no `execute` when the model sees them

The model is offered the tool definitions without their `execute` bodies. The
AI SDK then returns the tool call without running it, and the workflow runs the
body in its own `invokeTool` activity. Passing the real tools to `generateText`
would run each body inside the model call, where it is not checkpointed, and the
workflow would then run it a second time.

## TODO(vercel-ai-adapter)

`grep -rn 'TODO(vercel-ai-adapter)' packages/vercel-ai` lists the open work:
reading the runner's `maxIterations` into the metadata record, and discovering
Dapr components for it.
