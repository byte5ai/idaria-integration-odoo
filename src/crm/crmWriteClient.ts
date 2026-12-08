/**
 * The CRM write path of ADR 0421: the only code in this plugin that sends a
 * write to Odoo. It is not published as a service; `crmTools.ts` calls it
 * with a confirmed draft only.
 *
 * - Two operations and no other: W1 `crm.lead` `create` (+ the "recorded for"
 *   log note) and W2 `message_post` with `subtype_xmlid = mail.mt_note` on one
 *   `crm.lead`. The client composes every call; no method, model or keyword
 *   argument comes from the caller. There is no generic `execute`.
 * - Every request first asks `checkTarget()` (live settings, the guard of
 *   §7) and goes only to the origin it returns. Redirects are not followed
 *   (`redirect: 'manual'`); a redirect answer is a failed write.
 * - No retry of a sent request. A rate-limited request is retried before it
 *   is sent (`HttpRateLimitError` is thrown by `ctx.http` up front); a
 *   request that may have reached Odoo is never sent twice.
 */

import type { WriteTargetVerdict } from './crmWriteGuard.js';

/** The tag every created opportunity carries (ADR 0421 §1, §8). */
export const CRM_IDARIA_TAG = 'idaria';

/** Fields of `crm.lead` a proposal may set (ADR 0421 §1, W1). */
export const CRM_OPPORTUNITY_FIELD_ALLOWLIST = [
  'name',
  'partner_id',
  'expected_revenue',
  'date_deadline',
  'description',
] as const;

export type CrmWriteErrorCode =
  | 'crm_target_refused'
  | 'crm_redirect_refused'
  | 'crm_auth_failed'
  | 'crm_tag_missing'
  | 'crm_odoo_refused'
  | 'crm_outcome_unknown';

/** A write that did not happen, or whose outcome is not known. */
export class CrmWriteError extends Error {
  constructor(
    readonly code: CrmWriteErrorCode,
    /** Internal detail for `ctx.log` only (ADR 0406): never a tool result. */
    readonly detail: string,
    /** The guard's code when `code` is `crm_target_refused`. */
    readonly guardCode?: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = 'CrmWriteError';
  }
}

export interface CrmOpportunityValues {
  readonly name: string;
  readonly partnerId?: number;
  readonly expectedRevenue?: number;
  /** `YYYY-MM-DD`. */
  readonly dateDeadline?: string;
  readonly description?: string;
}

export interface CrmWriteClientOptions {
  /** `ctx.http` with the rate-limit retry (`odooFetchFromContext`). */
  readonly fetchImpl: typeof fetch;
  /** Live guard verdict (ADR 0421 §7), asked before every request. */
  readonly checkTarget: () => WriteTargetVerdict;
  readonly db: string;
  readonly login: string;
  readonly apiKey: string;
  readonly maxBytes: number;
}

type JsonRpcParams = { service: string; method: string; args: unknown[] };

/** Odoo answered with a JSON-RPC error: the request reached Odoo and was refused. */
class OdooRefusal extends Error {}

/**
 * One instance per executed draft: it authenticates once, runs the draft's
 * calls and is dropped.
 */
export class CrmWriteClient {
  private uid: number | undefined;
  /** `null` = not asked yet. */
  private major: number | undefined | null = null;

  constructor(private readonly opts: CrmWriteClientOptions) {}

  /** W1: create the opportunity, then post the "recorded for" log note. */
  async createOpportunity(
    values: CrmOpportunityValues,
    recordedForNote: string,
  ): Promise<{ leadId: number; noteId: number | undefined; noteError?: CrmWriteError }> {
    const tagId = await this.findIdariaTag();
    const vals: Record<string, unknown> = {
      name: values.name,
      type: 'opportunity',
      user_id: false,
      tag_ids: [[6, 0, [tagId]]],
    };
    if (values.partnerId !== undefined) vals['partner_id'] = values.partnerId;
    if (values.expectedRevenue !== undefined) vals['expected_revenue'] = values.expectedRevenue;
    if (values.dateDeadline !== undefined) vals['date_deadline'] = values.dateDeadline;
    // `crm.lead.description` is an Html field: the ORM stores a string as
    // HTML (sanitised, but links and images survive). The text is escaped and
    // its line breaks kept, so nothing the model wrote renders as markup.
    if (values.description !== undefined) vals['description'] = plainTextToHtml(values.description);
    const created = await this.callKw('crm.lead', 'create', [vals], {}, 'write');
    const leadId = Array.isArray(created) ? created[0] : created;
    if (typeof leadId !== 'number' || !Number.isInteger(leadId) || leadId <= 0) {
      throw new CrmWriteError('crm_outcome_unknown', `create answered a ${typeof created}`);
    }
    try {
      const noteId = await this.postNote(leadId, recordedForNote);
      return { leadId, noteId };
    } catch (err) {
      const noteError =
        err instanceof CrmWriteError ? err : new CrmWriteError('crm_outcome_unknown', errorClass(err));
      return { leadId, noteId: undefined, noteError };
    }
  }

  /**
   * W2: an internal log note (never `mail.mt_comment`, no recipients). The
   * body is plain text. Odoo 17 and later escape a plain-string body
   * themselves (HTML needs `Markup`, which RPC cannot send); older versions
   * store it as HTML, so there the plugin escapes it. An unknown version is
   * escaped too: double escaping shows entities, never markup.
   */
  async postNote(leadId: number, body: string): Promise<number> {
    const major = await this.serverMajor();
    const sent = major !== undefined && major >= 17 ? body : plainTextToHtml(body);
    const posted = await this.callKw(
      'crm.lead',
      'message_post',
      [[leadId]],
      { body: sent, message_type: 'comment', subtype_xmlid: 'mail.mt_note' },
      'write',
    );
    const id = Array.isArray(posted) ? posted[0] : posted;
    if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
      throw new CrmWriteError('crm_outcome_unknown', `message_post answered a ${typeof posted}`);
    }
    return id;
  }

  /** Odoo's major version (`common.version`), or `undefined`. */
  private async serverMajor(): Promise<number | undefined> {
    if (this.major !== null) return this.major;
    try {
      const info = await this.rpc({ service: 'common', method: 'version', args: [] }, 'read');
      const first = isRecord(info) && Array.isArray(info['server_version_info']) ? info['server_version_info'][0] : undefined;
      this.major = typeof first === 'number' && Number.isInteger(first) ? first : undefined;
    } catch (err) {
      if (err instanceof CrmWriteError && err.code === 'crm_target_refused') throw err;
      this.major = undefined;
    }
    return this.major;
  }

  /** The id of the existing `idaria` tag. The plugin never creates it. */
  private async findIdariaTag(): Promise<number> {
    const found = await this.callKw('crm.tag', 'search', [[['name', '=', CRM_IDARIA_TAG]]], { limit: 1 }, 'read');
    const id = Array.isArray(found) ? found[0] : undefined;
    if (typeof id !== 'number') {
      throw new CrmWriteError('crm_tag_missing', `no crm.tag named ${CRM_IDARIA_TAG}`);
    }
    return id;
  }

  private async callKw(
    model: 'crm.lead' | 'crm.tag',
    method: 'create' | 'message_post' | 'search',
    args: unknown[],
    kwargs: Record<string, unknown>,
    kind: 'read' | 'write',
  ): Promise<unknown> {
    const uid = await this.authenticate();
    return this.rpc(
      { service: 'object', method: 'execute_kw', args: [this.opts.db, uid, this.opts.apiKey, model, method, args, kwargs] },
      kind,
    );
  }

  private async authenticate(): Promise<number> {
    if (this.uid !== undefined) return this.uid;
    const uid = await this.rpc(
      { service: 'common', method: 'authenticate', args: [this.opts.db, this.opts.login, this.opts.apiKey, {}] },
      'read',
    );
    if (typeof uid !== 'number' || !Number.isInteger(uid) || uid <= 0) {
      throw new CrmWriteError('crm_auth_failed', 'authenticate did not return a uid');
    }
    this.uid = uid;
    return uid;
  }

  /**
   * One JSON-RPC request. `kind` decides what an unclear failure means: for a
   * read nothing was written (`crm_odoo_refused`), for a write the outcome is
   * unknown unless Odoo answered with an error (`crm_outcome_unknown`).
   */
  private async rpc(params: JsonRpcParams, kind: 'read' | 'write'): Promise<unknown> {
    const verdict = this.opts.checkTarget();
    if (!verdict.ok) {
      throw new CrmWriteError('crm_target_refused', `guard refused: ${verdict.code}`, verdict.code);
    }
    const url = `${verdict.origin}/jsonrpc`;
    let response: Response;
    try {
      response = await this.opts.fetchImpl(url, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'call', params }),
      });
    } catch (err) {
      // Refused by ctx.http before sending (host, budget) or a network error:
      // for a write the request may have reached Odoo.
      throw new CrmWriteError(kind === 'write' ? 'crm_outcome_unknown' : 'crm_odoo_refused', errorClass(err));
    }
    if (response.status >= 300 && response.status < 400) {
      throw new CrmWriteError('crm_redirect_refused', `HTTP ${String(response.status)}`);
    }
    try {
      return await this.readResult(response);
    } catch (err) {
      if (err instanceof OdooRefusal) throw new CrmWriteError('crm_odoo_refused', err.message);
      throw new CrmWriteError(kind === 'write' ? 'crm_outcome_unknown' : 'crm_odoo_refused', errorClass(err));
    }
  }

  private async readResult(response: Response): Promise<unknown> {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > this.opts.maxBytes) throw new Error('response too large');
    if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null) throw new Error('not a JSON-RPC answer');
    if ('error' in parsed) throw new OdooRefusal(odooErrorMessage((parsed as { error: unknown }).error));
    if ('result' in parsed) return (parsed as { result: unknown }).result;
    throw new Error('not a JSON-RPC answer');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The exception class Odoo named (`odoo.exceptions.AccessError`), never its
 * message: an Odoo message can quote field values (ADR 0421 §6).
 */
function odooErrorMessage(error: unknown): string {
  const data = isRecord(error) ? error['data'] : undefined;
  const name = isRecord(data) ? data['name'] : undefined;
  return typeof name === 'string' && /^[\w.]{1,120}$/.test(name) ? name : 'odoo_error';
}

/** The class of a local error (and a network cause code), never its message. */
function errorClass(err: unknown): string {
  if (!(err instanceof Error)) return 'non_error_thrown';
  const cause = (err as { cause?: unknown }).cause;
  const code = isRecord(cause) && typeof cause['code'] === 'string' ? cause['code'] : undefined;
  return code ? `${err.name} (${code.slice(0, 40)})` : err.name;
}

/** Plain text as safe HTML: escaped, line breaks kept, one paragraph. */
export function plainTextToHtml(text: string): string {
  const escaped = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  return `<p>${escaped.replace(/\r?\n/g, '<br>')}</p>`;
}
