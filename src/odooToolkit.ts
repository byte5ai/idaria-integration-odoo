import { z } from 'zod';
import {
  ALLOWED_METHODS,
  ALLOWED_MODELS,
  allowedFieldsOf,
  allowedMethodsOf,
  executeOdoo,
  isHrModel,
  MAIL_MESSAGE_ALLOWED_FIELDS,
  MAIL_MESSAGE_QUERY_FIELDS,
  type OdooScope,
} from './odooCore.js';
import type { OdooClient } from './odooClient.js';
import { OdooClientError } from './odooClient.js';
import type {
  EntityRefBus,
  LocalHelperTool,
  ToolPIIField,
} from './kernel-types.js';
import type { OdooResponseCache } from './odooResponseCache.js';
import { FILTER_UNAVAILABLE_TEXT, type AccountingFilter } from './accountingExclusions.js';
import { many2oneIdColumn } from './crm/crmReadResult.js';

const ExecuteInputSchema = z.object({
  model: z.string().min(1).max(120),
  method: z.enum([...ALLOWED_METHODS] as [string, ...string[]]),
  positional_args: z.array(z.unknown()).default([]),
  kwargs: z.record(z.unknown()).default({}),
  with_ids: z.boolean().optional(),
});

const MAX_OUTPUT_CHARS = 60_000;

/**
 * Stable-id PII annotations for `odoo_execute` results, keyed by scope.
 *
 * Odoo `search_read` / `read` return a top-level array of records;
 * every many2one field is a `[id, label]` tuple. The harness's
 * Privacy Shield stable-id pre-pass masks the label (`[1]`) keyed by
 * the id (`[0]`), so an employee name is tokenised as a whole unit
 * before it reaches the public LLM and restored — identity-stable,
 * homonym-safe — on the way back. This is what fixes the live
 * HR-Urlaubsranking leak where `employee_id: [116, "Matthias Bärwald"]`
 * surfaced as `«PERSON_53» Bärwald` (partial-name leak) or invented
 * "Platz N" labels.
 *
 * Person-reference many2one fields and contact scalars of the scope's
 * models are listed. A record that lacks the field contributes no leaf,
 * so over-listing is safe for privacy; where a field name is a person on
 * one model and not on another (`parent_id`: an employee's manager, a
 * department's parent department) the declaration masks both, which
 * costs readability, never privacy. Bare `name` fields stay unannotated:
 * `name` is a person on `hr.employee` but a journal / account / job label
 * elsewhere, and a generic tool cannot tell which model produced the
 * row — the NER detectors remain the net for those.
 */
function odooM2oPii(field: string): ToolPIIField {
  return {
    path: '[].'.concat(field, '[1]'),
    idPath: '[].'.concat(field, '[0]'),
    type: 'PERSON',
  };
}

/**
 * A many2one field of a CRM read result: the CRM scope splits `[id, label]`
 * into the label in the field's own column and the id in `<field>_id`
 * (`crm/crmReadResult.ts`, E2E finding B7), so the label column is declared
 * and the id column is its dedup key.
 */
function odooCrmM2oPii(field: string): ToolPIIField {
  return { path: '[].'.concat(field), idPath: '[].'.concat(many2oneIdColumn(field)), type: 'PERSON' };
}

/** Record authors and activity owners: `res.users` on every model (F7). */
const AUDIT_USER_PII: readonly ToolPIIField[] = [
  odooM2oPii('create_uid'),
  odooM2oPii('write_uid'),
  odooM2oPii('activity_user_id'),
];

/**
 * A scalar contact field (`email_from`, `phone` …). The value itself is the
 * dedup key: the same address in two rows is one token, two addresses on one
 * record stay two tokens (the record id would merge them).
 */
function odooScalarPii(field: string, type: NonNullable<ToolPIIField['type']>): ToolPIIField {
  const path = '[].'.concat(field);
  return { path, idPath: path, type };
}

const PII_FIELDS_BY_SCOPE: Record<OdooScope, readonly ToolPIIField[]> = {
  hr: [
    odooM2oPii('employee_id'),
    odooM2oPii('user_id'),
    odooM2oPii('manager_id'),
    // integration-odoo 0.9.0 (privacy P5): managers, coaches, approvers.
    // `parent_id` is a department's parent department on hr.department and
    // is masked there too (see above).
    odooM2oPii('parent_id'),
    odooM2oPii('coach_id'),
    odooM2oPii('leave_manager_id'),
    odooM2oPii('first_approver_id'),
    odooM2oPii('second_approver_id'),
    odooM2oPii('hr_responsible_id'),
    // hr.applicant: the applicant and their contact data.
    odooM2oPii('partner_id'),
    odooM2oPii('candidate_id'),
    odooScalarPii('partner_name', 'PERSON'),
    odooScalarPii('email_from', 'EMAIL'),
    odooScalarPii('partner_phone', 'PHONE'),
    // hr.employee work contact data (private_* are red-line fields).
    odooScalarPii('work_email', 'EMAIL'),
    odooScalarPii('work_phone', 'PHONE'),
    odooScalarPii('mobile_phone', 'PHONE'),
    odooM2oPii('work_contact_id'),
    ...AUDIT_USER_PII,
  ],
  accounting: [
    odooM2oPii('partner_id'),
    odooM2oPii('user_id'),
    odooM2oPii('invoice_user_id'),
    // integration-odoo 0.9.0 (privacy P3).
    odooM2oPii('commercial_partner_id'),
    odooM2oPii('employee_id'), // account.analytic.line
    { ...odooM2oPii('partner_bank_id'), type: 'IBAN' },
    odooScalarPii('invoice_partner_display_name', 'PERSON'),
    // res.partner contact data.
    odooScalarPii('email', 'EMAIL'),
    odooScalarPii('phone', 'PHONE'),
    odooScalarPii('mobile', 'PHONE'),
    odooScalarPii('street', 'ADDRESS'),
    odooScalarPii('street2', 'ADDRESS'),
    odooScalarPii('zip', 'ADDRESS'),
    odooScalarPii('city', 'ADDRESS'),
    odooScalarPii('vat', 'ORG'),
    // integration-odoo 0.9.2 (privacy review of #22): further person fields
    // of res.partner and account.move that odoo_execute and odoo_query can
    // read. `parent_id` is a contact's company or person here.
    odooM2oPii('parent_id'),
    odooM2oPii('partner_shipping_id'),
    odooScalarPii('email_formatted', 'EMAIL'),
    odooScalarPii('email_normalized', 'EMAIL'),
    odooScalarPii('phone_sanitized', 'PHONE'),
    odooScalarPii('contact_address', 'ADDRESS'),
    odooScalarPii('contact_address_complete', 'ADDRESS'),
    odooScalarPii('commercial_company_name', 'ORG'),
    odooScalarPii('company_name', 'ORG'),
    ...AUDIT_USER_PII,
  ],
  // integration-odoo 0.9.0 — `crm.lead` is a person model in the kernel's
  // catalogue (ADR 0091). E-mail and phone are always personal; stage,
  // revenue and probability are left to the administrator's `non_personal_fields`.
  crm: [
    odooCrmM2oPii('partner_id'),
    odooCrmM2oPii('user_id'),
    odooCrmM2oPii('commercial_partner_id'),
    odooScalarPii('street', 'ADDRESS'),
    odooScalarPii('street2', 'ADDRESS'),
    odooScalarPii('zip', 'ADDRESS'),
    odooScalarPii('city', 'ADDRESS'),
    odooScalarPii('contact_name', 'PERSON'),
    odooScalarPii('email_from', 'EMAIL'),
    odooScalarPii('email', 'EMAIL'),
    odooScalarPii('phone', 'PHONE'),
    odooScalarPii('mobile', 'PHONE'),
    odooScalarPii('partner_name', 'ORG'),
    odooScalarPii('vat', 'ORG'),
    // Review of #25: as a pair a many2one column was `unknown` to the shield
    // and masked; as a bare name a one-word value can pass as an id or enum.
    // So every person-bearing many2one of the CRM models is declared:
    // res.partner `parent_id` (the contact's company), mail.activity.type
    // `default_user_id`, crm.lead `partner_assigned_id` (partner assignment
    // module); `referred` ("Referred By") and `email_cc` are free text.
    odooCrmM2oPii('parent_id'),
    odooCrmM2oPii('default_user_id'),
    odooCrmM2oPii('partner_assigned_id'),
    odooScalarPii('referred', 'PERSON'),
    odooScalarPii('email_cc', 'EMAIL'),
    // mail.message (E2E finding B3): who wrote a note. The note text
    // (`body`) is deliberately NOT declared (Marcel, 2026-12-08, ADR 0429):
    // a declared field is masked whatever the administrator says, and the CRM
    // agent has to read and summarise notes. It reaches the model only after
    // the administrator lists `odoo_crm_execute:mail.message/body` in the privacy
    // guard's `non_personal_fields`; the identity detector still masks it.
    odooCrmM2oPii('author_id'),
    odooCrmM2oPii('create_uid'),
    odooCrmM2oPii('write_uid'),
    odooCrmM2oPii('activity_user_id'),
  ],
};

/**
 * The `odoo_execute` declarations of `scopes`, for a tool whose records sit
 * under the key `itemsKey` of an envelope (`odoo_query`'s `{ …, records: [ … ] }`):
 * `[].partner_id[1]` becomes `records[].partner_id[1]`. One declaration source
 * for both tools, so a person field declared for `odoo_execute` is declared
 * for `odoo_query` too (issue #22). Duplicate paths (a field declared in two
 * scopes) are listed once, the first scope's entry winning. Only for scopes
 * whose results keep Odoo's raw `[id, label]` many2one pairs (accounting, HR):
 * the CRM declarations name the `<field>_id` columns of its normalised rows.
 *
 * @internal exported for the tests
 */
export function odooPiiFieldsUnder(
  itemsKey: string,
  scopes: readonly OdooScope[],
): readonly ToolPIIField[] {
  if (scopes.includes('crm')) {
    throw new Error('odooPiiFieldsUnder: the CRM declarations name normalised columns, not raw Odoo pairs');
  }
  const seen = new Set<string>();
  const out: ToolPIIField[] = [];
  for (const scope of scopes) {
    for (const field of PII_FIELDS_BY_SCOPE[scope]) {
      const path = itemsKey.concat(field.path);
      if (seen.has(path)) continue;
      seen.add(path);
      out.push({ ...field, path, idPath: itemsKey.concat(field.idPath) });
    }
  }
  return out;
}

/**
 * Builds the single `odoo_execute` tool for a helper. The tool is
 * scope-locked at construction time — the accounting helper can't
 * accidentally query HR models and vice versa. Output is serialised as
 * compact JSON and bounded in size so a runaway `search_read` with no
 * `limit` doesn't swamp the helper's context.
 */
export function createOdooExecuteTool(
  scope: OdooScope,
  deps: {
    client: OdooClient;
    entityRefBus: EntityRefBus;
    responseCache?: OdooResponseCache;
    accountingFilter?: AccountingFilter;
  },
): LocalHelperTool {
  const allowedModels = [...ALLOWED_MODELS[scope]].sort().join(', ');
  return {
    piiFields: PII_FIELDS_BY_SCOPE[scope],
    spec: {
      name: 'odoo_execute',
      description: [
        `Run a read-only Odoo execute_kw call in the ${scope} scope.`,
        `Allowed models: ${allowedModels}.`,
        `Allowed methods: ${[...ALLOWED_METHODS].join(', ')}.`,
        'Returns the raw Odoo result as JSON (no "{result: …}" wrapper).',
        scope === 'hr'
          ? 'HR red-line fields (wages, tax IDs, bank details, private contact info, emergency contacts) are blocked server-side and will be rejected if requested or stripped from responses.'
          : '',
        scope === 'crm'
          ? 'Results of search_read and read are made readable: a many2one field holds the display name, its record id is in `<field>_id` (`partner_id: "Azure Interior"`, `partner_id_id: 14`). Filter with the field itself and that id (`["partner_id", "=", 14]`); the `_id` column exists only in results, never name it in a domain or in `fields`. When the result is shown as a table (`deliver_data`), pass `with_ids: false`: the table then has one column per field with the name only, no `_id` columns. An unset field is null (a boolean field stays false); note texts and other HTML fields are plain text.'
          : '',
        scope === 'crm'
          ? '`res.users` is readable for its name only: name `fields` from id, name, display_name; other fields, `read_group` and reads without `fields` are rejected. Opportunities are `crm.lead` records with `type = opportunity`.'
          : '',
        scope === 'crm'
          ? `\`mail.message\` gives the internal log notes of a \`crm.lead\` record (opportunity or lead), nothing else: messages and e-mails of the chatter are not readable. Only search, search_read and search_count; the domain must contain ['model', '=', 'crm.lead'] and ['res_id', '=', <lead id>] (or 'in' a list of lead ids), joined by AND only; the plugin adds the note filter itself (do not filter on message_type or subtype_id); name \`fields\` from ${[...MAIL_MESSAGE_ALLOWED_FIELDS].join(', ')}; the domain and \`order\` may only name ${[...MAIL_MESSAGE_QUERY_FIELDS].join(', ')}.`
          : '',
      ]
        .filter((s) => s.length > 0)
        .join(' '),
      input_schema: {
        type: 'object',
        properties: {
          model: { type: 'string' },
          method: {
            type: 'string',
            enum: [...ALLOWED_METHODS],
          },
          positional_args: {
            type: 'array',
            description:
              "Odoo execute_kw positional args. `[domain]` for search/search_read, `[ids]` for read, `[domain, measures, groupby]` for read_group.",
          },
          kwargs: {
            type: 'object',
            description:
              "Odoo execute_kw kwargs — typically `{fields: [...], limit: N, order: '...'}`.",
          },
          ...(scope === 'crm'
            ? {
                with_ids: {
                  type: 'boolean',
                  description:
                    'search_read and read only. false: many2one fields hold the name only, without their `<field>_id` column (use it for a table shown with deliver_data). Default true.',
                },
              }
            : {}),
        },
        required: ['model', 'method'],
      },
    },
    async handle(input: unknown): Promise<string> {
      const parsed = ExecuteInputSchema.safeParse(input);
      if (!parsed.success) {
        return `Error: invalid odoo_execute input — ${parsed.error.issues
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('; ')}`;
      }
      const { model, method, positional_args, kwargs, with_ids } = parsed.data;
      try {
        const outcome = await executeOdoo(
          {
            scope,
            model,
            method,
            positionalArgs: positional_args,
            kwargs: kwargs as Record<string, unknown>,
            withIds: with_ids,
          },
          deps,
        );
        if (!outcome.ok) {
          switch (outcome.error.kind) {
            case 'method_not_allowed':
              return `Error: method_not_allowed — ${outcome.error.method}. Allowed on ${model}: ${[...allowedMethodsOf(model)].join(', ')}.`;
            case 'model_not_allowed':
              // An HR model outside the HR scope gets the same answer as the
              // generic tools and the facade: HR data has one way in (ADR 0440).
              if (scope !== 'hr' && isHrModel(outcome.error.model)) {
                return `Error: hr_model_not_available — "${outcome.error.model}" holds HR data, which the ${scope} tools do not read. Use the Odoo HR tools.`;
              }
              return `Error: model_not_allowed — ${outcome.error.model} is not in the ${scope} whitelist (${allowedModels}).`;
            case 'hr_red_line_field':
              return `Error: hr_red_line_field — field \`${outcome.error.field}\` ist server-side gesperrt. Nicht abrufbar.`;
            case 'field_not_allowed':
              return `Error: field_not_allowed — ${outcome.error.model}: \`${outcome.error.field}\` is not readable here. Allowed: ${[...allowedFieldsOf(outcome.error.model)].join(', ')}.${
                outcome.error.model === 'mail.message' ? ` In the domain and \`order\` only: ${[...MAIL_MESSAGE_QUERY_FIELDS].join(', ')}.` : ''
              }`;
            case 'domain_not_allowed':
              return `Error: domain_not_allowed — ${outcome.error.model}: ${outcome.error.reason}.`;
            case 'filter_unavailable':
              return FILTER_UNAVAILABLE_TEXT(outcome.error.model);
            default: {
              // A refusal is never a result: a new kind fails here first.
              const unknown: never = outcome.error;
              return `Error: request_not_allowed — ${String((unknown as { kind?: unknown }).kind)}.`;
            }
          }
        }
        return boundedResultJson(outcome.result, MAX_OUTPUT_CHARS);
      } catch (err) {
        // Surface network + upstream errors to the helper so it can decide
        // whether to retry or report to the user — instead of bubbling up
        // through the whole stack as a thrown exception.
        if (err instanceof OdooClientError) {
          return `Error: odoo_upstream_${String(err.status)} — ${err.message}`;
        }
        const msg = err instanceof Error ? err.message : String(err);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const cause = (err as any)?.cause;
        const causeCode = cause && typeof cause === 'object' ? (cause as Record<string, unknown>)['code'] : undefined;
        return `Error: odoo_network_error — ${msg}${causeCode ? ` (cause=${String(causeCode)})` : ''}`;
      }
    },
  };
}

/**
 * The tool result as JSON of at most `maxChars`, and always valid JSON of the
 * same shape, so the declared `piiFields` paths (`[].partner_id[1]` …) still
 * resolve on a shortened result (cutting the JSON string mid-record made the
 * declaration miss and left the result to the NER detectors alone).
 *
 * - An array keeps as many leading records as fit and ends with one marker
 *   object `{ _truncated: true, … }`; a declared path finds no PII leaf in it.
 * - An object (`fields_get`) keeps as many leading keys as fit, plus
 *   `_truncated`.
 * - Anything else that does not fit is replaced by the marker alone.
 */
export function boundedResultJson(result: unknown, maxChars: number): string {
  const json = JSON.stringify(result) ?? 'null';
  if (json.length <= maxChars) return json;
  const marker = (kept: number, total: number): Record<string, unknown> => ({
    _truncated: true,
    original_chars: json.length,
    kept,
    total,
    hint: 'Result shortened — narrow it with `limit`, a tighter domain or fewer `fields`.',
  });
  if (Array.isArray(result)) {
    const kept: unknown[] = [];
    let size = 2 + JSON.stringify(marker(result.length, result.length)).length;
    for (const row of result) {
      const rowSize = (JSON.stringify(row) ?? 'null').length + 1;
      if (size + rowSize > maxChars) break;
      kept.push(row);
      size += rowSize;
    }
    return JSON.stringify([...kept, marker(kept.length, result.length)]);
  }
  if (typeof result === 'object' && result !== null) {
    const entries = Object.entries(result as Record<string, unknown>);
    const kept: Record<string, unknown> = {};
    let size = 2 + JSON.stringify({ _truncated: marker(entries.length, entries.length) }).length;
    let count = 0;
    for (const [key, value] of entries) {
      const entrySize = JSON.stringify({ [key]: value }).length - 1;
      if (size + entrySize > maxChars) break;
      kept[key] = value;
      size += entrySize;
      count += 1;
    }
    return JSON.stringify({ ...kept, _truncated: marker(count, entries.length) });
  }
  return JSON.stringify(marker(0, 1));
}
