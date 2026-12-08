/**
 * Who a CRM tool call is for (ADR 0421 §2–§4). Every fact comes from the
 * kernel, never from tool input:
 *
 * - the call context (`NativeToolCallContext`): handed to the tool by the
 *   plugin that registered it, and stated again by the kernel's own
 *   `turnContext` service (`current().toolCall`). When both are there they
 *   must agree; a mismatch is refused, so a registering plugin cannot hand on
 *   another person's context.
 * - the turn id and the unattended mark: from `turnContext` only.
 *
 * Fail closed: no `turnContext` service, no turn id, an unattended turn, no
 * agent or no caller principal ⇒ no key.
 */

import type { NativeToolCallContext } from '@idaria/plugin-api';

/**
 * The kernel's `turnContext` service as this plugin sees it: `unknown`. It is
 * a raw kernel bridge without an SDK contract (idaria `src/index.ts`, "pre-S+8
 * bridge"; goes away with ADR 0408), so nothing about its shape is trusted.
 * {@link readTurnScope} is the only place that reads it.
 */
export type CrmTurnContextSource = unknown;

/** What {@link readTurnScope} extracted from the turn scope. */
export interface CrmTurnScope {
  readonly turnId: string | undefined;
  readonly unattended: boolean;
  readonly toolCall: NativeToolCallContext | undefined;
}

export type CrmCallRefusalCode =
  | 'crm_no_turn_context'
  | 'crm_turn_context_unreadable'
  | 'crm_no_turn_id'
  | 'crm_unattended'
  | 'crm_no_caller'
  | 'crm_context_mismatch';

export interface CrmCall {
  /** Draft key: agent, channel type, conversation (may be empty), principal. */
  readonly key: string;
  readonly turnId: string;
  readonly agentSlug: string;
  readonly callerPrincipalId: string;
  /** Who the write is recorded for, as it goes into Odoo: the display name
   *  the channel stated, else a neutral phrase ({@link recordedForOf}).
   *  Never the principal: a raw user id is not a person (ADR 0421 §4). */
  readonly recordedFor: string;
}

/** Longest display name kept; a longer one is cut. */
const MAX_RECORDED_FOR = 120;

/**
 * What "erfasst für" says when the channel stated no name. The web chat
 * (`http`, kernel `webAccountOrigin`) states none in kernel v0.277.3: its turn
 * has neither `origin.speaker` nor a channel identity, so `callerUserRef` is
 * absent. The phrase names the channel, never the principal.
 */
const NEUTRAL_RECORDED_FOR: Readonly<Record<string, string>> = {
  http: 'eine Person im Web-Chat von idaria',
  teams: 'eine Person in Microsoft Teams',
};
const NEUTRAL_RECORDED_FOR_OTHER = 'eine Person über idaria';

/**
 * The "recorded for" text of a call: the channel's display name of the
 * caller (control characters and runs of white space folded to one space,
 * cut at {@link MAX_RECORDED_FOR} code points, so no surrogate pair is split),
 * else the neutral phrase of the channel.
 */
export function recordedForOf(context: NativeToolCallContext | undefined): string {
  const raw = context?.callerUserRef?.displayName;
  const folded =
    typeof raw === 'string'
      ? raw
          .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
          .replace(/\s+/g, ' ')
          .trim()
      : '';
  const name = Array.from(folded).slice(0, MAX_RECORDED_FOR).join('').trim();
  if (name !== '') return name;
  const channelType = nonEmpty(context?.channelType)?.trim().toLowerCase() ?? '';
  return NEUTRAL_RECORDED_FOR[channelType] ?? NEUTRAL_RECORDED_FOR_OTHER;
}

export type CrmCallResolution =
  | { readonly ok: true; readonly call: CrmCall }
  | { readonly ok: false; readonly code: CrmCallRefusalCode };

const KEY_FIELDS = ['agentSlug', 'channelType', 'conversationId', 'callerPrincipalId'] as const;

function nonEmpty(value: string | undefined): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

const CONTEXT_STRING_FIELDS = [
  'agentSlug',
  'channelType',
  'conversationId',
  'inboundEventId',
  'callerPrincipalId',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A well-formed `NativeToolCallContext`, or `undefined` if any member is off. */
function readToolCall(raw: unknown): NativeToolCallContext | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const field of CONTEXT_STRING_FIELDS) {
    const value = raw[field];
    if (value === undefined) continue;
    if (typeof value !== 'string') return undefined;
    out[field] = value;
  }
  const ref = raw['callerUserRef'];
  if (ref !== undefined) {
    if (!isRecord(ref) || typeof ref['kind'] !== 'string' || typeof ref['id'] !== 'string') return undefined;
    const name = ref['displayName'];
    if (name !== undefined && typeof name !== 'string') return undefined;
    out['callerUserRef'] = { kind: ref['kind'], id: ref['id'], ...(name !== undefined ? { displayName: name } : {}) };
  }
  return out as NativeToolCallContext;
}

/**
 * Read the turn scope from the `turnContext` service, defensively. Returns
 * `'absent'` without the service and `'unreadable'` when it, `current()` or a
 * member has an unexpected shape or throws: both are refusals (fail closed).
 * Only `current()` is called; nothing is entered or run.
 */
export function readTurnScope(service: unknown): CrmTurnScope | 'absent' | 'unreadable' {
  if (service === undefined || service === null) return 'absent';
  if (!isRecord(service) && typeof service !== 'function') return 'unreadable';
  const current = (service as Record<string, unknown>)['current'];
  if (typeof current !== 'function') return 'unreadable';
  let scope: unknown;
  try {
    scope = (current as () => unknown).call(service);
  } catch {
    return 'unreadable';
  }
  if (scope === undefined) return { turnId: undefined, unattended: false, toolCall: undefined };
  if (!isRecord(scope)) return 'unreadable';
  const turnId = scope['turnId'];
  const placeholder = scope['turnIdIsPlaceholder'];
  const unattended = scope['mcpUnattended'];
  const toolCall = scope['toolCall'];
  if (turnId !== undefined && typeof turnId !== 'string') return 'unreadable';
  if (placeholder !== undefined && typeof placeholder !== 'boolean') return 'unreadable';
  if (unattended !== undefined && typeof unattended !== 'boolean') return 'unreadable';
  const parsedToolCall = toolCall === undefined ? undefined : readToolCall(toolCall);
  if (toolCall !== undefined && parsedToolCall === undefined) return 'unreadable';
  // A placeholder id (the web chat's outer scope, `http-chat-<scope>`) is the
  // same for every turn of a session: it cannot tell the proposing turn from
  // a later one, so it counts as no turn id.
  return {
    turnId: placeholder === true ? undefined : turnId,
    unattended: unattended === true,
    toolCall: parsedToolCall,
  };
}

export function resolveCrmCall(
  turns: CrmTurnContextSource,
  handed: NativeToolCallContext | undefined,
): CrmCallResolution {
  const turn = readTurnScope(turns);
  if (turn === 'absent') return { ok: false, code: 'crm_no_turn_context' };
  if (turn === 'unreadable') return { ok: false, code: 'crm_turn_context_unreadable' };
  if (turn.unattended) return { ok: false, code: 'crm_unattended' };
  const turnId = nonEmpty(turn.turnId);
  if (!turnId) return { ok: false, code: 'crm_no_turn_id' };
  if (handed !== undefined && readToolCall(handed) === undefined) {
    return { ok: false, code: 'crm_context_mismatch' };
  }
  const stated = turn.toolCall;
  if (stated && handed) {
    for (const field of KEY_FIELDS) {
      if ((nonEmpty(stated[field]) ?? '') !== (nonEmpty(handed[field]) ?? '')) {
        return { ok: false, code: 'crm_context_mismatch' };
      }
    }
  }
  const context = stated ?? handed;
  const agentSlug = nonEmpty(context?.agentSlug);
  const callerPrincipalId = nonEmpty(context?.callerPrincipalId);
  if (!agentSlug || !callerPrincipalId) return { ok: false, code: 'crm_no_caller' };
  const channelType = nonEmpty(context?.channelType) ?? '';
  // A web-chat turn without a conversation id is keyed by agent, channel
  // type and person (ADR 0421 §2).
  const conversationId = nonEmpty(context?.conversationId) ?? '';
  return {
    ok: true,
    call: {
      key: JSON.stringify([agentSlug, channelType, conversationId, callerPrincipalId]),
      turnId,
      agentSlug,
      callerPrincipalId,
      recordedFor: recordedForOf(context),
    },
  };
}
