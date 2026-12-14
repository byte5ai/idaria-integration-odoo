/**
 * The CRM write tools of ADR 0421: `odoo_crm_propose_opportunity`,
 * `odoo_crm_propose_note`, `odoo_crm_confirm`, `odoo_crm_discard`.
 *
 * Propose writes nothing to Odoo: it validates the input against rule 1,
 * reads what the preview needs over the CRM connection, stores a draft under
 * the caller's key and returns the preview, composed from the stored draft.
 * Confirm takes no argument; it executes the open draft of the same key, not
 * in the turn that proposed it, after the live guard check. Discard drops it.
 *
 * A preview is a FIELD LIST (E2E finding B11): a top-level array of rows
 * `{ feld, wert, name }`, one row per shown value, in a fixed order. As one
 * wide row it was a table of 15 columns, unreadable in a Teams thread; the
 * privacy shield renders a top-level array of rows as a narrow table. The
 * shield masks whole columns (privacy-guard v4 `declaredPii.ts`), never one
 * cell, so a person's value and an Odoo name (customer, person it is recorded
 * for, duplicate titles, the lead's name) stand in `name`, the one declared
 * column; labels stand in `feld`, plugin-made values in `wert`. Every other
 * value in `wert` is one the model passed in itself, after the kernel
 * restored surrogates, so it can hold real names (title, revenue, date,
 * description, note text). `feld` is proposed as not personal (ADR 0430,
 * {@link CRM_NON_PERSONAL_FIELDS}); `wert` is not, because of its free text.
 * A duplicate is one row: id, stage and
 * revenue in `wert`, its title and customer in `name`. Refusals stay one
 * object `{ ok: false, code, message }`; the write result of confirm stays
 * one flat row. A many2one value is its name, never an `[id, name]` pair
 * (E2E finding B7).
 *
 * Tool results follow ADR 0406 / ADR 0078: a stable `code` and a fixed
 * sentence. The log carries codes and error classes, never Odoo's message
 * text or a field value (ADR 0421 §6).
 */

import type { NativeToolCallContext, WriteCapability } from '@idaria/plugin-api';
import { z } from 'zod';

import type { LocalSubAgentTool, ToolPIIField } from '../kernel-types.js';
import { executeOdoo } from '../odooCore.js';
import type { OdooReadToolDeps } from '../odooReadTools.js';
import { resolveCrmCall, type CrmCall, type CrmTurnContextSource } from './crmCallContext.js';
import {
  CRM_DRAFT_TTL_MS,
  type CrmDraft,
  type CrmDraftStore,
  type CrmDuplicate,
  type CrmNoteDraft,
  type CrmOpportunityDraft,
} from './crmDrafts.js';
import { CRM_IDARIA_TAG, CrmWriteClient, CrmWriteError } from './crmWriteClient.js';
import { checkWriteTarget, type WriteTargetVerdict } from './crmWriteGuard.js';

export const CRM_TOOL_NAMES = {
  proposeOpportunity: 'odoo_crm_propose_opportunity',
  proposeNote: 'odoo_crm_propose_note',
  confirm: 'odoo_crm_confirm',
  discard: 'odoo_crm_discard',
} as const;

/** A CRM toolkit tool: gets the kernel's call context as second argument. */
export interface OdooCrmTool extends LocalSubAgentTool {
  handle(input: unknown, context?: NativeToolCallContext): Promise<string>;
  /** Pass to `ctx.tools.register` (ADR 0421 §5): set on `odoo_crm_confirm`. */
  readonly writeCapabilities?: readonly WriteCapability[];
  /**
   * Pass to `ctx.tools.register` (ADR 0430, plugin-api 1.127.0): the result
   * columns proposed as not personal. A proposal only; the operator decides.
   */
  readonly nonPersonalFields?: readonly string[];
}

/** Live settings, read again for every check (ADR 0421 §5, §7). */
export interface CrmLiveSettings {
  readonly writesEnabled: boolean;
  readonly writeHosts: unknown;
  readonly crmUrl: string | undefined;
  readonly mainUrl: string | undefined;
}

/** What the write client of one draft needs besides the guard and database. */
export interface CrmWriteConnection {
  /** `ctx.http` with the rate-limit retry (`odooFetchFromContext`). */
  readonly fetchImpl: typeof fetch;
  readonly login: string;
  readonly apiKey: string;
  readonly maxBytes: number;
}

export interface CrmToolDeps {
  /** Read deps over the CRM connection (whitelist, cache, entity refs). */
  readonly read: OdooReadToolDeps;
  readonly drafts: CrmDraftStore;
  /** The kernel's `turnContext` service, untyped (`readTurnScope`);
   *  absent or unreadable ⇒ every call is refused. */
  readonly turns: CrmTurnContextSource;
  readonly live: () => CrmLiveSettings;
  /** `odoo_crm_url` at activation: the URL the connection's key belongs to. */
  readonly activationCrmUrl: string;
  /** Credentials of the CRM connection; the write client is built per draft. */
  readonly writeConnection: CrmWriteConnection;
  readonly log: (msg: string) => void;
  readonly now?: () => number;
}

const MAX_NAME = 200;
const MAX_TEXT = 4000;
const MAX_DUPLICATES = 5;

/** The log note posted with a created opportunity, before the person's name. */
const LOG_NOTE_PREFIX = 'Angelegt durch idaria, erfasst für';

const ProposeOpportunityInput = z
  .object({
    name: z.string().trim().min(1).max(MAX_NAME),
    partner_id: z.number().int().positive().optional(),
    expected_revenue: z.number().finite().min(0).max(1e12).optional(),
    date_deadline: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .refine((v) => !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v))
      .optional(),
    description: z.string().trim().min(1).max(MAX_TEXT).optional(),
  })
  .strict();

const ProposeNoteInput = z
  .object({
    lead_id: z.number().int().positive(),
    text: z.string().trim().min(1).max(MAX_TEXT),
  })
  .strict();

const NoArguments = z.object({}).strict();

const REFUSALS: Record<string, string> = {
  crm_no_turn_context: 'CRM writes need the kernel turn context; this host does not provide it. Nothing was proposed or written.',
  crm_turn_context_unreadable: 'The kernel turn context has an unexpected shape; CRM writes stay closed. Nothing was proposed or written.',
  crm_no_turn_id: 'This call runs outside a turn of its own (no turn id). Nothing was proposed or written.',
  crm_unattended: 'This turn runs without a person (routine or trigger). CRM writes need a person who confirms; nothing was proposed or written.',
  crm_no_caller: 'This turn names no person (for example a consultation in the web chat). Only the person who asks can propose and confirm a CRM write; ask them to address the CRM agent directly. Nothing was written.',
  crm_context_mismatch: 'The call context does not match the turn the kernel runs. Nothing was proposed or written.',
  crm_writes_disabled: 'CRM writing is switched off for this instance. Nothing was written.',
  crm_write_hosts_empty: 'No Odoo host is allowed for CRM writes (setting odoo_crm_write_hosts is empty). Nothing was written.',
  crm_invalid_url: 'The CRM connection URL is not usable for writes. Nothing was written.',
  crm_host_not_allowed: 'The CRM connection points to a host that is not in odoo_crm_write_hosts. Nothing was written.',
  crm_same_host_test_mode: 'Test mode: the CRM connection points to the same Odoo as the main connection, so writing is blocked. Nothing was written.',
  crm_connection_changed: 'The CRM connection was changed since the plugin started; it has to be restarted before it can write. Nothing was written.',
  invalid_input: 'The proposal does not fit what may be written (see the tool description). Nothing was proposed.',
  crm_partner_not_found: 'No customer (res.partner) with this id is readable in the CRM. Nothing was proposed.',
  crm_lead_not_found: 'No CRM record (crm.lead) with this id is readable. Nothing was proposed.',
  crm_tag_missing: `The Odoo tag "${CRM_IDARIA_TAG}" does not exist in the CRM database. An Odoo user has to create it once (CRM → Configuration → Tags). Nothing was written.`,
  crm_read_failed: 'The CRM could not be read for the preview. Nothing was proposed.',
  crm_no_open_draft: 'There is no open proposal of this person in this conversation. Nothing was written.',
  crm_draft_expired: 'The proposal expired (15 minutes) and was dropped. Nothing was written; propose again if it is still wanted.',
  crm_same_turn: 'The person has not answered the preview yet: a proposal cannot be confirmed in the turn that made it. Show the preview and wait for their reply. Nothing was written.',
  crm_target_refused: 'The write target was refused by the guard. Nothing was written.',
  crm_redirect_refused: 'Odoo answered with a redirect; CRM writes follow none. Nothing was written.',
  crm_auth_failed: 'The CRM user was not accepted by Odoo. Nothing was written.',
  crm_odoo_refused: 'Odoo refused the write. Nothing was written.',
  crm_outcome_unknown: 'The write was sent, but its outcome is unknown. Ask the person to look in Odoo before proposing again; a record created after all shows up as a duplicate in the next preview.',
};

function refusal(code: string): string {
  return JSON.stringify({ ok: false, code, message: REFUSALS[code] ?? 'Refused. Nothing was written.' });
}

function sameUrl(a: string | undefined, b: string | undefined): boolean {
  const norm = (v: string | undefined): string => (v ?? '').trim().replace(/\/+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

/** A many2one name column whose record id is in `<path>_id`. */
function m2oPii(path: string): ToolPIIField {
  return { path, idPath: `${path}_id`, type: 'PERSON' };
}

/** A scalar person-name column; its value is its own dedup key. */
function namePii(path: string): ToolPIIField {
  return { path, idPath: path, type: 'PERSON' };
}

/** The last row of every preview: what happens next, for the person and the model. */
const NEXT_STEP =
  'Noch nichts geschrieben. Erst nach einem ausdrücklichen Ja in einer späteren Nachricht wird genau das geschrieben ' +
  `(${CRM_TOOL_NAMES.confirm}, ohne Argumente); sonst verwerfen (${CRM_TOOL_NAMES.discard}).`;

/** One row of a preview's field list (see the module comment). */
interface PreviewRow {
  readonly feld: string;
  readonly wert?: string;
  /** A person's or an Odoo name; the one declared, masked column. */
  readonly name?: string;
}

/** The propose tools' declared PII: the `name` column of the field list. */
const PREVIEW_PII: readonly ToolPIIField[] = [namePii('[].name')];

/** The columns of a refusal (`refusal`): a stable code and its fixed sentence. */
const REFUSAL_COLUMNS = ['code', 'message'] as const;

/**
 * The columns each write tool proposes as not personal (ADR 0430). Only
 * columns whose every value is a constant of this plugin. Never one that can
 * hold Odoo data or text somebody wrote: not `wert` (title, description and
 * note text stand there), not `name`, `description`, `note_text`, `lead_name`.
 */
export const CRM_NON_PERSONAL_FIELDS = {
  [CRM_TOOL_NAMES.proposeOpportunity]: ['feld', ...REFUSAL_COLUMNS],
  [CRM_TOOL_NAMES.proposeNote]: ['feld', ...REFUSAL_COLUMNS],
  [CRM_TOOL_NAMES.confirm]: ['status', 'operation', 'record_model', ...REFUSAL_COLUMNS],
  [CRM_TOOL_NAMES.discard]: ['status', ...REFUSAL_COLUMNS],
} as const satisfies Record<string, readonly string[]>;

/** The class of an error for the log, never its message (ADR 0421 §6). */
function errorClass(err: unknown): string {
  if (err instanceof CrmWriteError) return `${err.code}: ${err.detail}`;
  if (err instanceof Error) {
    const status = (err as { status?: unknown }).status;
    return typeof status === 'number' ? `${err.name} ${String(status)}` : err.name;
  }
  return 'non_error_thrown';
}

export function createCrmWriteTools(deps: CrmToolDeps): OdooCrmTool[] {
  const now = deps.now ?? Date.now;

  const checkTarget = (): WriteTargetVerdict => {
    const live = deps.live();
    if (!sameUrl(live.crmUrl, deps.activationCrmUrl)) return { ok: false, code: 'crm_connection_changed' };
    return checkWriteTarget(live);
  };

  const logWrite = (outcome: string, op: string, call: CrmCall | undefined, extra: string): void => {
    deps.log(
      `[odoo-crm] write ${outcome} op=${op} agent=${call?.agentSlug ?? '-'} principal=${call?.callerPrincipalId ?? '-'} ${extra}`.trimEnd(),
    );
  };

  /** A refused or expired write: record and host of the draft where known, `-` otherwise (AUT-53). */
  const logStopped = (outcome: 'refused' | 'expired', op: string, call: CrmCall | undefined, draft: CrmDraft | undefined, code: string): void => {
    logWrite(outcome, op, call, `${draftTarget(draft)} code=${code}`);
  };

  async function readCrm(
    model: string,
    method: string,
    positionalArgs: unknown[],
    kwargs: Record<string, unknown>,
  ): Promise<unknown[]> {
    const outcome = await executeOdoo({ scope: 'crm', model, method, positionalArgs, kwargs }, deps.read);
    if (!outcome.ok) throw new Error(`read refused: ${outcome.error.kind}`);
    return Array.isArray(outcome.result) ? outcome.result : [];
  }

  /** Shared opening of both propose tools: who, and may it be written at all. */
  async function openProposal(
    op: string,
    context: NativeToolCallContext | undefined,
  ): Promise<{ call: CrmCall; target: { host: string; database: string } } | string> {
    const resolved = resolveCrmCall(deps.turns, context);
    if (!resolved.ok) {
      logStopped('refused', op, undefined, undefined, resolved.code);
      return refusal(resolved.code);
    }
    const verdict = checkTarget();
    if (!verdict.ok) {
      logStopped('refused', op, resolved.call, undefined, verdict.code);
      return refusal(verdict.code);
    }
    const tags = await readCrm('crm.tag', 'search', [[['name', '=', CRM_IDARIA_TAG]]], { limit: 1 });
    if (tags.length === 0) return refusal('crm_tag_missing');
    const database = await deps.read.client.getDb();
    return { call: resolved.call, target: { host: verdict.host, database } };
  }

  const proposeOpportunity: OdooCrmTool = {
    spec: {
      name: CRM_TOOL_NAMES.proposeOpportunity,
      description: [
        'Propose a new opportunity (crm.lead, type opportunity) in the Odoo CRM. Writes nothing:',
        'it stores a draft for the person who asked and returns its preview as a field list: rows of feld (label), wert (value) and name (a person or Odoo name). Show every row in this order, unchanged, as a two- or three-column table; never pick single rows.',
        'Up to five open opportunities that look like duplicates follow as rows "Mögliche Dublette" (id, stage, expected revenue in wert; title and customer in name).',
        'Only these fields can be set: name (required), partner_id (an existing customer id read with odoo_execute on res.partner), expected_revenue, date_deadline (YYYY-MM-DD), description (plain text).',
        `Fixed by the plugin: type opportunity, tag "${CRM_IDARIA_TAG}", Odoo's first stage, no salesperson, and an internal log note naming the person it was recorded for.`,
        "A new proposal replaces this person's open one. The draft expires after 15 minutes.",
      ].join(' '),
      input_schema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Title of the opportunity.' },
          partner_id: { type: 'integer', description: 'Id of an existing res.partner (customer).' },
          expected_revenue: { type: 'number', description: 'Expected revenue in the company currency.' },
          date_deadline: { type: 'string', description: 'Expected closing date, YYYY-MM-DD.' },
          description: { type: 'string', description: 'Internal notes on the opportunity (plain text).' },
        },
        required: ['name'],
      },
    },
    piiFields: PREVIEW_PII,
    nonPersonalFields: CRM_NON_PERSONAL_FIELDS[CRM_TOOL_NAMES.proposeOpportunity],
    async handle(input, context) {
      const op = 'create_opportunity';
      const parsed = ProposeOpportunityInput.safeParse(input);
      if (!parsed.success) return refusal('invalid_input');
      try {
        const opened = await openProposal(op, context);
        if (typeof opened === 'string') return opened;
        const { call, target } = opened;
        const v = parsed.data;
        let partnerName: string | undefined;
        if (v.partner_id !== undefined) {
          const rows = await readCrm('res.partner', 'read', [[v.partner_id]], { fields: ['id', 'display_name'] });
          const row = rows[0] as { display_name?: unknown } | undefined;
          if (!row) return refusal('crm_partner_not_found');
          partnerName = typeof row.display_name === 'string' ? row.display_name : String(v.partner_id);
        }
        const open: unknown[] = [['type', '=', 'opportunity'], ['stage_id.is_won', '=', false]];
        const match: unknown[] =
          v.partner_id !== undefined
            ? ['|', ['partner_id', '=', v.partner_id], ['name', 'ilike', v.name]]
            : [['name', 'ilike', v.name]];
        const duplicates = (await readCrm('crm.lead', 'search_read', [[...open, ...match]], {
          fields: ['id', 'name', 'partner_id', 'stage_id', 'expected_revenue'],
          limit: MAX_DUPLICATES,
          order: 'id desc',
        })) as CrmDuplicate[];
        const createdAt = now();
        const draft: CrmOpportunityDraft = {
          kind: 'opportunity',
          turnId: call.turnId,
          createdAt,
          expiresAt: createdAt + CRM_DRAFT_TTL_MS,
          recordedFor: call.recordedFor,
          target,
          values: {
            name: v.name,
            ...(v.partner_id !== undefined ? { partnerId: v.partner_id } : {}),
            ...(v.expected_revenue !== undefined ? { expectedRevenue: v.expected_revenue } : {}),
            ...(v.date_deadline !== undefined ? { dateDeadline: v.date_deadline } : {}),
            ...(v.description !== undefined ? { description: v.description } : {}),
          },
          ...(partnerName !== undefined ? { partnerName } : {}),
          logNote: `${LOG_NOTE_PREFIX} ${call.recordedFor}.`,
          duplicates,
        };
        const { replaced } = deps.drafts.put(call.key, draft);
        logWrite('proposed', op, call, `host=${target.host}`);
        return JSON.stringify([...opportunityPreview(draft), ...pendingRows(draft, replaced)]);
      } catch (err) {
        deps.log(`[odoo-crm] preview read failed op=${op}: ${errorClass(err)}`);
        return refusal('crm_read_failed');
      }
    },
  };

  const proposeNote: OdooCrmTool = {
    spec: {
      name: CRM_TOOL_NAMES.proposeNote,
      description: [
        'Propose an internal log note on one existing CRM record (crm.lead). Writes nothing:',
        'it stores a draft for the person who asked and returns its preview as a field list: rows of feld (label), wert (value) and name (a person or Odoo name), with the exact note text and its last line. Show every row in this order, unchanged, as a two- or three-column table; never pick single rows.',
        'The note is always an internal log note (no message, no mail to followers); the plugin adds a last line naming the person it was recorded for.',
        "A new proposal replaces this person's open one. The draft expires after 15 minutes.",
      ].join(' '),
      input_schema: {
        type: 'object',
        properties: {
          lead_id: { type: 'integer', description: 'Id of the crm.lead the note belongs to.' },
          text: { type: 'string', description: 'The note text (plain text).' },
        },
        required: ['lead_id', 'text'],
      },
    },
    piiFields: PREVIEW_PII,
    nonPersonalFields: CRM_NON_PERSONAL_FIELDS[CRM_TOOL_NAMES.proposeNote],
    async handle(input, context) {
      const op = 'post_note';
      const parsed = ProposeNoteInput.safeParse(input);
      if (!parsed.success) return refusal('invalid_input');
      try {
        const opened = await openProposal(op, context);
        if (typeof opened === 'string') return opened;
        const { call, target } = opened;
        const rows = await readCrm('crm.lead', 'read', [[parsed.data.lead_id]], {
          fields: ['id', 'name', 'partner_id'],
        });
        const lead = rows[0] as { name?: unknown; partner_id?: unknown } | undefined;
        if (!lead) return refusal('crm_lead_not_found');
        const createdAt = now();
        const draft: CrmNoteDraft = {
          kind: 'note',
          turnId: call.turnId,
          createdAt,
          expiresAt: createdAt + CRM_DRAFT_TTL_MS,
          recordedFor: call.recordedFor,
          target,
          leadId: parsed.data.lead_id,
          leadName: typeof lead.name === 'string' ? lead.name : String(parsed.data.lead_id),
          // The CRM read gives the customer's name (`crm/crmReadResult.ts`).
          leadPartner: lead.partner_id ?? null,
          text: parsed.data.text,
          body: `${parsed.data.text}\n\n${noteFooter(call.recordedFor)}`,
        };
        const { replaced } = deps.drafts.put(call.key, draft);
        logWrite('proposed', op, call, `record=crm.lead/${String(draft.leadId)} host=${target.host}`);
        return JSON.stringify([...notePreview(draft), ...pendingRows(draft, replaced)]);
      } catch (err) {
        deps.log(`[odoo-crm] preview read failed op=${op}: ${errorClass(err)}`);
        return refusal('crm_read_failed');
      }
    },
  };

  const confirm: OdooCrmTool = {
    spec: {
      name: CRM_TOOL_NAMES.confirm,
      description: [
        'Write the open CRM proposal of the person in this conversation to Odoo, exactly as previewed.',
        'Call it only on an explicit yes from the person who asked, given in a later message after they saw the preview; never on a partial yes or a request to change something (propose again instead). Takes no arguments:',
        'it can only release the draft of the person who is speaking now, never one of somebody else, and not in the turn that proposed it.',
      ].join(' '),
      input_schema: { type: 'object', properties: {}, required: [] },
    },
    writeCapabilities: [
      { dataClass: 'odoo.crm.lead', operation: 'create' },
      { dataClass: 'odoo.mail.message', operation: 'create' },
    ],
    piiFields: [m2oPii('partner'), namePii('lead_partner'), namePii('recorded_for')],
    nonPersonalFields: CRM_NON_PERSONAL_FIELDS[CRM_TOOL_NAMES.confirm],
    async handle(input, context) {
      if (!NoArguments.safeParse(input ?? {}).success) return refusal('invalid_input');
      const resolved = resolveCrmCall(deps.turns, context);
      if (!resolved.ok) {
        logStopped('refused', 'confirm', undefined, undefined, resolved.code);
        return refusal(resolved.code);
      }
      const call = resolved.call;
      const seen = deps.drafts.peek(call.key);
      if (seen.state === 'missing') {
        logStopped('refused', 'confirm', call, undefined, 'crm_no_open_draft');
        return refusal('crm_no_open_draft');
      }
      if (seen.state === 'open' && seen.draft.turnId === call.turnId) {
        logStopped('refused', opOf(seen.draft), call, seen.draft, 'crm_same_turn');
        return refusal('crm_same_turn');
      }
      // Used once: taken out before any request is sent (ADR 0421 §3).
      const taken = deps.drafts.take(call.key);
      if (taken.state !== 'open') {
        logStopped('expired', opOf(seen.draft), call, seen.draft, 'crm_draft_expired');
        return refusal('crm_draft_expired');
      }
      const draft = taken.draft;
      const op = opOf(draft);
      const verdict = checkTarget();
      if (!verdict.ok) {
        logStopped('refused', op, call, draft, verdict.code);
        return refusal(verdict.code);
      }
      const client = new CrmWriteClient({ ...deps.writeConnection, checkTarget, db: draft.target.database });
      try {
        if (draft.kind === 'opportunity') {
          const result = await client.createOpportunity(draft.values, draft.logNote);
          const noteCode = result.noteError?.code;
          logWrite(
            'executed',
            op,
            call,
            `record=crm.lead/${String(result.leadId)} host=${verdict.host}${noteCode ? ` note=${noteCode}` : ''}`,
          );
          if (result.noteError) deps.log(`[odoo-crm] log note after create failed: ${errorClass(result.noteError)}`);
          return JSON.stringify({
            ok: true,
            status: 'written',
            operation: 'create crm.lead (opportunity)',
            record_model: 'crm.lead',
            record_id: result.leadId,
            record_url: leadUrl(verdict.origin, result.leadId),
            ...opportunityColumns(draft, ''),
            recorded_for: draft.recordedFor,
            log_note_id: result.noteId ?? null,
            log_note_failed: result.noteId === undefined,
            log_note_message:
              result.noteId === undefined
                ? `The opportunity was created (id ${String(result.leadId)}), but the log note naming the person failed: ${REFUSALS[noteCode ?? 'crm_outcome_unknown'] ?? ''}`
                : null,
          });
        }
        const noteId = await client.postNote(draft.leadId, draft.body);
        logWrite('executed', op, call, `record=crm.lead/${String(draft.leadId)} message=${String(noteId)} host=${verdict.host}`);
        return JSON.stringify({
          ok: true,
          status: 'written',
          operation: 'internal log note on crm.lead',
          record_model: 'crm.lead',
          record_id: draft.leadId,
          record_url: leadUrl(verdict.origin, draft.leadId),
          lead_name: draft.leadName,
          ...shown('lead_partner', draft.leadPartner),
          message_id: noteId,
          note_text: draft.text,
          note_footer: noteFooter('<recorded_for>'),
          recorded_for: draft.recordedFor,
        });
      } catch (err) {
        const code = err instanceof CrmWriteError ? (err.guardCode ?? err.code) : 'crm_outcome_unknown';
        logWrite('failed', op, call, `code=${code} host=${verdict.host}`);
        deps.log(`[odoo-crm] write failed: ${errorClass(err)}`);
        return refusal(code);
      }
    },
  };

  const discard: OdooCrmTool = {
    spec: {
      name: CRM_TOOL_NAMES.discard,
      description:
        'Drop the open CRM proposal of the person in this conversation without writing anything. Takes no arguments.',
      input_schema: { type: 'object', properties: {}, required: [] },
    },
    nonPersonalFields: CRM_NON_PERSONAL_FIELDS[CRM_TOOL_NAMES.discard],
    async handle(input, context) {
      if (!NoArguments.safeParse(input ?? {}).success) return refusal('invalid_input');
      const resolved = resolveCrmCall(deps.turns, context);
      if (!resolved.ok) return refusal(resolved.code);
      const taken = deps.drafts.take(resolved.call.key);
      if (taken.state === 'missing') return refusal('crm_no_open_draft');
      if (taken.state === 'expired') {
        logStopped('expired', opOf(taken.draft), resolved.call, taken.draft, 'crm_draft_expired');
        return refusal('crm_draft_expired');
      }
      logWrite('discarded', opOf(taken.draft), resolved.call, '');
      return JSON.stringify({ ok: true, status: 'discarded', nothing_written: true });
    },
  };

  return [proposeOpportunity, proposeNote, confirm, discard];
}

/** `record=` and `host=` of a draft for the log; an opportunity has no record before it is written. */
function draftTarget(draft: CrmDraft | undefined): string {
  if (!draft) return 'record=- host=-';
  const record = draft.kind === 'note' ? `crm.lead/${String(draft.leadId)}` : '-';
  return `record=${record} host=${draft.target.host}`;
}

function opOf(draft: CrmDraft): string {
  return draft.kind === 'opportunity' ? 'create_opportunity' : 'post_note';
}

/** The last line of a note; `recordedFor` is a name or the `<recorded_for>` placeholder. */
function noteFooter(recordedFor: string): string {
  return `— erfasst für ${recordedFor} (idaria)`;
}

/** Odoo's empty value (`false`), `null`, `undefined` and `''`: nothing to show. */
function isEmptyValue(value: unknown): boolean {
  return value === undefined || value === null || value === false || value === '';
}

/**
 * `{ [key]: value }`, or nothing when the value is empty: an unset field is
 * left out of a preview or result instead of showing a raw `false` / `null`
 * ("Ansprechpartner: false", E2E finding B7). A many2one column that is left
 * out also gives its declared `piiFields` path no leaf, as Odoo's `false` did.
 */
function shown(key: string, value: unknown): Record<string, unknown> {
  return isEmptyValue(value) ? {} : { [key]: value };
}

/** The opportunity's set fields as flat columns, `prefix` + field name. */
function opportunityColumns(draft: CrmOpportunityDraft, prefix: string): Record<string, unknown> {
  const v = draft.values;
  return {
    [`${prefix}name`]: v.name,
    ...(v.partnerId !== undefined
      ? { [`${prefix}partner`]: draft.partnerName ?? String(v.partnerId), [`${prefix}partner_id`]: v.partnerId }
      : {}),
    ...shown(`${prefix}expected_revenue`, v.expectedRevenue),
    ...shown(`${prefix}date_deadline`, v.dateDeadline),
    ...shown(`${prefix}description`, v.description),
  };
}

/** `{ feld, wert }`, or nothing when the value is empty (E2E finding B7). */
function valueRow(feld: string, value: unknown): PreviewRow[] {
  return isEmptyValue(value) ? [] : [{ feld, wert: String(value) }];
}

/** Where the draft will be written: host and database in one cell. */
function targetRow(draft: CrmDraft): PreviewRow {
  return { feld: 'Ziel', wert: `${draft.target.host} · ${draft.target.database}` };
}

function opportunityPreview(draft: CrmOpportunityDraft): PreviewRow[] {
  const v = draft.values;
  return [
    { feld: 'Vorgang', wert: 'Neue Chance anlegen (crm.lead)' },
    targetRow(draft),
    { feld: 'Titel', wert: v.name },
    ...(v.partnerId !== undefined
      ? [{ feld: 'Kunde', wert: `ID ${String(v.partnerId)}`, name: draft.partnerName ?? String(v.partnerId) }]
      : []),
    ...valueRow('Erwarteter Umsatz', v.expectedRevenue),
    ...valueRow('Abschluss bis', v.dateDeadline),
    ...valueRow('Beschreibung', v.description),
    { feld: 'Typ', wert: 'Verkaufschance' },
    { feld: 'Stufe', wert: 'erste Stufe in Odoo' },
    { feld: 'Verkäufer', wert: 'keiner (nicht zugewiesen)' },
    { feld: 'Tag', wert: CRM_IDARIA_TAG },
    { feld: 'Log-Notiz', wert: 'interne Notiz, keine Mail', name: draft.logNote },
    { feld: 'Mögliche Dubletten', wert: String(draft.duplicates.length) },
    ...draft.duplicates.map(duplicateRow),
  ];
}

/**
 * One duplicate as one row: `#22 · Proposition · 12000` in `wert`, its title
 * and customer (`Website-Relaunch · Azure Interior`) in `name`. A stage is a
 * stage name (`crm.stage/name`, not personal); an opportunity title is Odoo
 * data and may name a person, so it is masked with the customer.
 */
function duplicateRow(d: CrmDuplicate): PreviewRow {
  const join = (parts: unknown[]): string =>
    parts
      .filter((p) => !isEmptyValue(p))
      .map((p) => (typeof p === 'string' || typeof p === 'number' ? String(p) : JSON.stringify(p)))
      .join(' · ');
  return { feld: 'Mögliche Dublette', wert: join([`#${String(d.id)}`, d.stage_id, d.expected_revenue]), name: join([d.name, d.partner_id]) };
}

function notePreview(draft: CrmNoteDraft): PreviewRow[] {
  return [
    { feld: 'Vorgang', wert: 'Interne Log-Notiz an einer Chance (mail.mt_note), keine Mail' },
    targetRow(draft),
    { feld: 'Chance', wert: `#${String(draft.leadId)}`, name: draft.leadName },
    ...(isEmptyValue(draft.leadPartner) ? [] : [{ feld: 'Kunde', name: String(draft.leadPartner) }]),
    { feld: 'Notiztext', wert: draft.text },
    { feld: 'Letzte Zeile', name: noteFooter(draft.recordedFor) },
  ];
}

/** The closing rows of a preview: state, a replaced draft, expiry, next step. */
function pendingRows(draft: CrmDraft, replaced: boolean): PreviewRow[] {
  return [
    { feld: 'Status', wert: 'Entwurf, noch nichts geschrieben' },
    ...(replaced ? [{ feld: 'Vorheriger Entwurf', wert: 'ersetzt' }] : []),
    { feld: 'Gültig bis', wert: new Date(draft.expiresAt).toISOString() },
    { feld: 'Nächster Schritt', wert: NEXT_STEP },
  ];
}

function leadUrl(origin: string, id: number): string {
  return `${origin}/web#id=${String(id)}&model=crm.lead&view_type=form`;
}
