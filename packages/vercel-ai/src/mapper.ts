// Copyright (c) 2026-Present Diagrid Inc.
// SPDX-License-Identifier: BUSL-1.1

/**
 * Maps AI SDK agent settings onto the shared registry record.
 *
 * The record is the same one every adapter publishes, so a Catalyst project
 * lists a Vercel AI SDK agent next to a Mastra one.
 */

import { asSchema } from 'ai';
import {
  BaseAgentMapper,
  SupportedFrameworks,
  UNKNOWN_PROVIDER,
  type AgentMetadataRecord,
  type MapAgentMetadataOptions,
  type SupportedFramework,
  type ToolMetadata,
} from '@diagrid/agent-core';

import { resolveSettings, type VercelAgentSettings } from './settings';

const DEFAULT_AGENT_NAME = 'vercel-ai-agent';

interface ResolvedModel {
  readonly client: string;
  readonly provider: string;
  readonly modelId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * The model, whichever of the SDK's two forms it is in.
 *
 * A gateway id is a string, `openai/gpt-4o`. A provider model is an object with
 * `provider` (`openai.chat`) and `modelId`. Both are read structurally.
 */
function resolveModel(
  model: unknown,
  normalizeProvider: (moduleName: string | undefined) => string
): ResolvedModel {
  if (typeof model === 'string') {
    const slash = model.indexOf('/');
    return slash > 0 && slash < model.length - 1
      ? {
          client: model.slice(0, slash),
          provider: normalizeProvider(model.slice(0, slash)),
          modelId: model.slice(slash + 1),
        }
      : { client: '', provider: UNKNOWN_PROVIDER, modelId: model || 'unknown' };
  }

  if (isRecord(model) && typeof model['modelId'] === 'string') {
    const provider =
      typeof model['provider'] === 'string' ? model['provider'] : undefined;
    return {
      client: provider ?? '',
      provider: normalizeProvider(provider ?? model['modelId']),
      modelId: model['modelId'],
    };
  }

  return { client: '', provider: UNKNOWN_PROVIDER, modelId: 'unknown' };
}

/** Instructions as plain text, whether a string, a system message or a list. */
function instructionText(instructions: unknown): string[] {
  if (typeof instructions === 'string') {
    return instructions ? [instructions] : [];
  }
  if (Array.isArray(instructions)) {
    return instructions.flatMap(instructionText);
  }
  if (isRecord(instructions) && typeof instructions['content'] === 'string') {
    return [instructions['content']];
  }
  return [];
}

async function describeInputSchema(schema: unknown): Promise<string> {
  if (schema === undefined) {
    return '';
  }
  try {
    return JSON.stringify(await asSchema(schema as never).jsonSchema);
  } catch {
    return '';
  }
}

async function extractTools(
  settings: VercelAgentSettings
): Promise<ToolMetadata[]> {
  return Promise.all(
    Object.entries(settings.tools ?? {}).map(async ([name, tool]) => ({
      name,
      description: typeof tool.description === 'string' ? tool.description : '',
      args: await describeInputSchema(tool.inputSchema),
    }))
  );
}

export class VercelAiAgentMapper extends BaseAgentMapper {
  override readonly framework: SupportedFramework =
    SupportedFrameworks.VERCEL_AI;

  override async mapAgentMetadata(
    agent: unknown,
    options: MapAgentMetadataOptions = {}
  ): Promise<AgentMetadataRecord> {
    const settings = resolveSettings(agent);
    const instructions = instructionText(settings.instructions);
    const systemPrompt = instructions[0] ?? '';
    const name = options.name ?? settings.id ?? DEFAULT_AGENT_NAME;
    const model = resolveModel(settings.model, (moduleName) =>
      VercelAiAgentMapper.extractProvider(moduleName)
    );

    const record: Parameters<VercelAiAgentMapper['finalize']>[0] = {
      name,
      registeredAt: new Date().toISOString(),
      agent: {
        appid: '',
        type: 'VercelAiAgent',
        orchestrator: false,
        role: 'Assistant',
        goal: systemPrompt,
        instructions,
        systemPrompt,
        framework: this.framework,
        // TODO(vercel-ai-adapter): read the runner's `maxIterations`.
        maxIterations: 1,
        toolChoice: 'auto',
        metadata: null,
      },
      llm: {
        client: model.client,
        provider: model.provider,
        api: 'chat',
        model: model.modelId,
        baseUrl: null,
        resourceName: null,
        azureEndpoint: null,
        azureDeployment: null,
        promptTemplate: null,
      },
      // TODO(vercel-ai-adapter): populate from discovered Dapr components.
      pubsub: { resourceName: '', broadcastTopic: null, agentTopic: null },
      memory: { shortTerm: null, longTerm: null },
      registry: { resourceName: null, name: null },
      tools: await extractTools(settings),
    };

    if (options.schemaVersion !== undefined) {
      record.version = options.schemaVersion;
    }

    return this.finalize(record);
  }
}
