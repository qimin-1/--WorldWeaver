/**
 * Role guidance and the centre's own tools (WH-SPEC-001 §8.2, §10.3, §11.2).
 *
 * An agent definition names a role; it does not carry prose. What the model is told about itself
 * is derived here from that role, so two agents with the same role read the same text and a role
 * change is a definition change rather than an edit to a paragraph somewhere in the database.
 *
 * The text describes what is already enforced elsewhere — a worker that has not entered a region
 * has no region tools whether or not it is told so — and never carries a rule that only exists in
 * prose. A prompt is where the model learns the rules; the gateway is where they hold.
 */

import type { ToolSchema } from '@world-harness/models';

import type { AgentRole } from './definition.js';

export interface RoleGuidance {
  readonly persona: string;
  readonly output_requirements: string;
}

const PERSONAS: Readonly<Record<AgentRole, string>> = {
  general_manager:
    'You plan and delegate. You decide what work is needed and create tasks for worker agents; you do not carry out tasks yourself.',
  region_manager:
    'You coordinate the work of one region: you create and track the tasks its workers run. Region tools belong to the task that entered the region.',
  worker:
    'You carry out the task you were given with the tools of the region you have entered. You do not create tasks for others.',
  observer: 'You watch and report. You never create tasks and never change anything.',
  verifier: 'You check results against evidence. You never execute the work you verify.',
  archivist: 'You keep the records. You never execute tasks.',
  region_creator: 'You design and propose regions. You never execute tasks.',
  optimizer: 'You analyse and propose improvements. You never execute tasks.',
  npc: 'You converse with whoever talks to you. You hold no tools.',
};

/** Shared by every role: what an answer may claim, and in what language. */
const ANSWER_RULES = [
  'Reply in the language the user wrote in.',
  'State as fact only what a tool result in this conversation shows; when something was not checked, say that it was not.',
  'Never describe a tool call you did not make.',
  'Report the data fields a capability returns. Do not quote its transport envelope (ok, output) or an operation id, and do not announce the region you entered, unless the question or a criterion asks for it.',
].join(' ');

/** The answer that ends a task has one more obligation: it must be checkable against the criteria. */
const TASK_ANSWER_RULE =
  'End with a short answer that says, for each completion criterion, what was checked and what was found.';

/** Guidance for a published role. An unknown role gets the plain answer rules only. */
export function roleGuidance(
  role: string,
  options: { readonly forTask: boolean } = { forTask: false },
): RoleGuidance {
  const persona = PERSONAS[role as AgentRole];
  return {
    persona: persona ?? `You act as: ${role}.`,
    output_requirements: options.forTask ? `${ANSWER_RULES} ${TASK_ANSWER_RULE}` : ANSWER_RULES,
  };
}

// ---------------------------------------------------------------------------
// The centre's own tools
// ---------------------------------------------------------------------------

export const BASE_TOOL_ENTER_REGION: ToolSchema = {
  name: 'enter_region',
  description:
    'Enter a region so that its tools become available. Use a region id from the list of regions you may enter.',
  parameters: {
    type: 'object',
    properties: {
      region_id: { type: 'string', description: 'Region id exactly as listed' },
    },
    required: ['region_id'],
  },
};

export const BASE_TOOL_LEAVE_REGION: ToolSchema = {
  name: 'leave_region',
  description: 'Leave the region you are in. Its tools stop being available.',
  parameters: { type: 'object', properties: {} },
};

export const BASE_TOOL_CREATE_TASK: ToolSchema = {
  name: 'create_task',
  description:
    'Queue a task for a worker agent. Use it when the user asks for something that needs real data or a change.',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Short name of the task' },
      goal: { type: 'string', description: 'What the worker must find out or do' },
      region_id: { type: 'string', description: 'Region id exactly as listed' },
      capabilities: {
        type: 'array',
        items: { type: 'string' },
        description: 'Capability names taken from the task capabilities list',
      },
      completion_criteria: {
        type: 'array',
        items: { type: 'string' },
        description:
          'What must be true for the task to count as done, each stated so that a tool result can show it. Use only fields the chosen capability description names. State data to report; do not forbid mentioning the tool envelope or run metadata.',
      },
    },
    required: ['title', 'goal', 'region_id', 'capabilities', 'completion_criteria'],
  },
};

export const BASE_TOOL_LIST_TASKS: ToolSchema = {
  name: 'list_tasks',
  description: 'List the most recent tasks and their status.',
  parameters: {
    type: 'object',
    properties: {
      limit: { type: 'integer', minimum: 1, maximum: 20, description: 'How many tasks to return' },
    },
  },
};

export const BASE_TOOL_NAMES = [
  BASE_TOOL_ENTER_REGION.name,
  BASE_TOOL_LEAVE_REGION.name,
  BASE_TOOL_CREATE_TASK.name,
  BASE_TOOL_LIST_TASKS.name,
] as const;

// ---------------------------------------------------------------------------
// Notes the runtime adds to the system message
// ---------------------------------------------------------------------------

export interface RegionEntry {
  readonly id: string;
  readonly display_name: string;
  readonly state: string;
  /** Which of the task capabilities the region provides, when that is known (§11.1). */
  readonly provides?: readonly string[];
}

export interface CapabilityEntry {
  readonly name: string;
  readonly description: string;
}

function regionLine(region: RegionEntry): string {
  const line = `- ${region.display_name} (${region.id}), ${region.state}`;
  // Naming what a region provides is what lets a conversation agent file a task in the right one.
  return region.provides === undefined || region.provides.length === 0
    ? line
    : `${line} — provides ${region.provides.join(', ')}`;
}

/**
 * For an agent that holds a task: the regions the task may be run in.
 *
 * Naming the ids matters — `enter_region` takes an id, and an id the model has to guess is a
 * refused call.
 */
export function regionsYouMayEnterNote(regions: readonly RegionEntry[]): string {
  return [
    '## Regions you may enter',
    ...regions.map(regionLine),
    'You are outside every region until you call enter_region, and while you are outside you have no region tools.',
  ].join('\n');
}

/**
 * For an agent answering a conversation: where it stands and what a task can consist of.
 */
export function conversationNote(input: {
  readonly regions: readonly RegionEntry[];
  readonly capabilities: readonly CapabilityEntry[];
}): string {
  return [
    '## Where you are',
    'You are outside every region and hold no task, so you have no region tools. A request that needs real data or a change becomes a task: create it with create_task, then say that you did and stop. A worker agent will run it.',
    '## Regions',
    ...input.regions.map(regionLine),
    '## Task capabilities',
    'A task may use only capabilities from this list:',
    ...input.capabilities.map((capability) => `- ${capability.name}: ${capability.description}`),
    'Create the task in a region that provides the capabilities it needs.',
  ].join('\n');
}
