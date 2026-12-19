/**
 * `mail.message` in the CRM scope reads internal log notes of opportunities
 * and nothing else (E2E finding B3, narrowed for ADR 0429): no messages, no
 * filed e-mails, no notifications, even though they sit in the same chatter.
 *
 * `odooCore.checkMailMessageRequest` checks what the model asked for (record
 * pin, fields, no widening). This module then pins the request to notes
 * itself, since the model cannot know the note subtype's database id:
 *
 * - it resolves `mail.mt_note` by its xmlid, once per client, never a fixed
 *   id: `ir.model.data.check_object_reference`, which a sales user may call
 *   (reading `ir.model.data` directly is refused to them, idaria_crm_test,
 *   Odoo 17);
 * - it appends `message_type = 'comment'` and `subtype_id = <note subtype>`
 *   to every domain of the request;
 * - for `search_read` it also reads `model`, `message_type` and `subtype_id`,
 *   drops every row that is not a note of a `crm.lead`, and returns only the
 *   fields that were asked for.
 *
 * No import of `odooCore`: it imports this module.
 */

import type { OdooClient } from '../odooClient.js';

/** The only model whose messages the CRM scope reads. */
export const MAIL_MESSAGE_MODEL = 'crm.lead';

/** The only message type read: a chatter post, not an e-mail or notification. */
export const NOTE_MESSAGE_TYPE = 'comment';

/** The xmlid of Odoo's internal note subtype. */
export const NOTE_SUBTYPE_XMLID = { module: 'mail', name: 'mt_note' } as const;

/**
 * The only `mail.message` fields a request may name and a result keeps (CRM
 * scope): when, what, which kind, who wrote it, on which record. No
 * recipients, no e-mail addresses, no attachments, no tracking values.
 */
export const MAIL_MESSAGE_ALLOWED_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'date',
  'body',
  'subtype_id',
  'message_type',
  'author_id',
  'model',
  'res_id',
]);

/**
 * The only `mail.message` fields a domain or `order` may name. Narrower than
 * {@link MAIL_MESSAGE_ALLOWED_FIELDS}: a filter or sort on a content or author
 * field answers questions about it without reading it (`body ilike …` or
 * `author_id ilike …` over `search_count`), past the Privacy Shield, which
 * only sees results.
 */
export const MAIL_MESSAGE_QUERY_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'date',
  'model',
  'res_id',
  'message_type',
]);

/** Fields read in addition, to check each row (stripped unless asked for). */
const CHECK_FIELDS = ['model', 'message_type', 'subtype_id'] as const;

interface MessageRequest {
  readonly method: string;
  readonly positionalArgs: unknown[];
  readonly kwargs: Record<string, unknown>;
}

export type NotePinOutcome<T extends MessageRequest> =
  | { readonly ok: true; readonly request: T; readonly filter: (result: unknown) => unknown }
  | { readonly ok: false; readonly reason: string };

const noteSubtypeIds = new WeakMap<OdooClient, Promise<number | undefined>>();

/**
 * The database id of `mail.mt_note` in the client's Odoo, resolved once per
 * client. `undefined` when Odoo does not answer with a subtype id (or fails);
 * such a lookup is not kept, so the next call tries again.
 */
export function noteSubtypeIdOf(client: OdooClient): Promise<number | undefined> {
  const known = noteSubtypeIds.get(client);
  if (known) return known;
  const lookup = client
    .execute({
      model: 'ir.model.data',
      method: 'check_object_reference',
      positionalArgs: [NOTE_SUBTYPE_XMLID.module, NOTE_SUBTYPE_XMLID.name],
      kwargs: {},
    })
    .then(
      (ref) => {
        // `[model, id]`; the model must be the subtype model.
        const [model, id] = Array.isArray(ref) ? ref : [];
        return model === 'mail.message.subtype' && typeof id === 'number' && Number.isInteger(id) && id > 0 ? id : undefined;
      },
      () => undefined,
    );
  noteSubtypeIds.set(client, lookup);
  const forget = (): void => {
    if (noteSubtypeIds.get(client) === lookup) noteSubtypeIds.delete(client);
  };
  void lookup.then((id) => (id === undefined ? forget() : undefined));
  return lookup;
}

function pinned(domain: unknown, subtypeId: number): unknown {
  if (!Array.isArray(domain)) return domain;
  return [...domain, ['message_type', '=', NOTE_MESSAGE_TYPE], ['subtype_id', '=', subtypeId]];
}

function withCheckFields(list: unknown): unknown {
  if (!Array.isArray(list)) return list;
  return [...new Set([...list, ...CHECK_FIELDS])];
}

function isNoteOfLead(row: unknown, subtypeId: number): boolean {
  if (typeof row !== 'object' || row === null) return false;
  const r = row as Record<string, unknown>;
  const subtype = r['subtype_id'];
  const subtypeOf = Array.isArray(subtype) ? subtype[0] : subtype;
  return r['model'] === MAIL_MESSAGE_MODEL && r['message_type'] === NOTE_MESSAGE_TYPE && subtypeOf === subtypeId;
}

function keepOnly(row: unknown, fields: ReadonlySet<string>): unknown {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
    if (fields.has(key) && MAIL_MESSAGE_ALLOWED_FIELDS.has(key)) out[key] = value;
  }
  return out;
}

/**
 * Pin a checked `mail.message` request (not `fields_get`) to the internal
 * notes of `crm.lead` records. Refused when the note subtype cannot be
 * resolved: then nothing is read.
 */
export async function pinToNotes<T extends MessageRequest>(request: T, client: OdooClient): Promise<NotePinOutcome<T>> {
  const subtypeId = await noteSubtypeIdOf(client);
  if (subtypeId === undefined) {
    return { ok: false, reason: `the internal note subtype (${NOTE_SUBTYPE_XMLID.module}.${NOTE_SUBTYPE_XMLID.name}) cannot be resolved in this Odoo, so no notes are read` };
  }
  const isSearchRead = request.method === 'search_read';
  const [domain, fieldsArg, ...rest] = request.positionalArgs;
  const positionalArgs =
    request.positionalArgs.length === 0
      ? []
      : [pinned(domain, subtypeId), ...(request.positionalArgs.length > 1 ? [isSearchRead ? withCheckFields(fieldsArg) : fieldsArg] : []), ...rest];
  const kwargs: Record<string, unknown> = { ...request.kwargs };
  if (kwargs['domain'] !== undefined) kwargs['domain'] = pinned(kwargs['domain'], subtypeId);
  if (isSearchRead && kwargs['fields'] !== undefined) kwargs['fields'] = withCheckFields(kwargs['fields']);

  const asked = new Set<string>(
    [request.kwargs['fields'], isSearchRead ? fieldsArg : undefined]
      .filter(Array.isArray)
      .flat()
      .filter((f): f is string => typeof f === 'string'),
  );
  const filter = (result: unknown): unknown => {
    if (!isSearchRead) return result;
    if (!Array.isArray(result)) return [];
    return result.filter((row) => isNoteOfLead(row, subtypeId)).map((row) => keepOnly(row, asked));
  };
  return { ok: true, request: { ...request, positionalArgs, kwargs }, filter };
}
