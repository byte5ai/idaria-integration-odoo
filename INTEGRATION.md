# `@idaria/integration-odoo` — Integration Surface

**Source of truth for Builder-Agents that depend on this plugin.** Read this
before writing cross-integration code. The Builder-Boilerplate's CLAUDE.md
points at this file by convention; do NOT trust your training-memory of
"the Odoo client API" — it drifts.

## Service Registry

This plugin publishes these services on the kernel `ServiceRegistry`:

| Service Name   | TypeScript Type                                | Purpose                                              |
|----------------|------------------------------------------------|------------------------------------------------------|
| `odoo.client`  | `OdooClient` (`./src/odooClient.ts`)           | JSON-RPC wrapper, UID-cached, maxBytes-capped        |
| `odoo.cache`   | `OdooResponseCache` (`./src/odooResponseCache.ts`) | 5-min TTL response cache for stable models       |
| `odoo.schema`  | `OdooSchemaService` (`./src/odooSchema.ts`)    | Read whitelist + `fields_get` incl. `relation` (since 0.5.0) |

Plus optionally (only when `enrich_company` config-flag is set):

| Service Name   | TypeScript Type | Purpose                                |
|----------------|-----------------|----------------------------------------|
| `odoo.enrich`  | toolkit-side    | OpenRegister/NorthData company enrich  |

### `odoo.schema@1` — schema only (since 0.5.0)

```typescript
interface OdooSchemaService {
  // Whitelisted models, sorted, with their scope and the tools whose results
  // carry their fields: `odoo_execute`, plus `odoo_query` when
  // `odoo_generic_read_enabled` is on. No network call.
  // `crm` models appear only with the CRM connection configured (0.9.0); a
  // model in two scopes (`res.partner`) is listed once, under its primary one.
  listModels(): readonly { model: string; scope: 'hr' | 'accounting' | 'crm'; tools: readonly string[] }[];
  // One `fields_get` (type, relation, string, help) through the same guard as
  // the tools: whitelist, response cache, HR red-line fields left out.
  // Throws OdooSchemaError for a model outside the whitelist; passes an
  // OdooClientError (unreachable, auth) through.
  describeModel(model: string): Promise<readonly {
    name: string; type: string; relation?: string; label?: string; help?: string;
  }[]>;
}
```

No record is read through this service. The idaria kernel's privacy field
classification uses it to list relation fields (and what they point to) as
soon as the integration is activated.

## `odoo.agentToolkit.crm@1` — CRM scope and write path (since 0.9.0, ADR 0421)

Published **only** when the second, optional CRM connection is configured
(`odoo_crm_url`, `odoo_crm_login`, secret `odoo_crm_api_key`; `odoo_crm_db`
optional). Without it there are no CRM tools; nothing falls back to the main
connection. The consumer is the capability plugin `idaria-agent-odoo-crm`: it
registers the tools and brings the instructions, it cannot widen them.

```typescript
import type { NativeToolCallContext, WriteCapability } from '@idaria/plugin-api';
import type { OdooCrmAgentToolkit, OdooCrmTool } from '@idaria/integration-odoo';

interface OdooCrmAgentToolkit {
  readonly tools: ReadonlyArray<LocalHelperTool | OdooCrmTool>;
  readonly writesOffered: boolean; // the four write tools are in `tools`
}

interface OdooCrmTool extends LocalHelperTool {
  // Pass the kernel's call context through unchanged as the 2nd argument.
  handle(input: unknown, context?: NativeToolCallContext): Promise<string>;
  readonly writeCapabilities?: readonly WriteCapability[]; // set on odoo_crm_confirm
  // Columns proposed as not personal (ADR 0430, since 0.10.0): pass to
  // ctx.tools.register (needs plugin-api 1.127.0 in the registering plugin).
  readonly nonPersonalFields?: readonly string[];
  // piiFields as on every LocalHelperTool: pass to ctx.tools.register.
}
```

| Tool | Offered | Does |
|---|---|---|
| `odoo_execute` | always (with the CRM connection) | read-only `execute_kw` in the `crm` scope: `crm.lead`, `crm.stage`, `crm.team`, `crm.tag`, `crm.lost.reason`, `mail.activity.type`, `res.partner`, `res.users` (name only: `fields` from `id`, `name`, `display_name` required; other fields, `read_group`, other fields in domain/order (keyword or positional) refused and stripped; a CRM domain may not reach past a user's name through `user_id`, `user_ids`, `create_uid`, `write_uid`, `activity_user_id`). `mail.message` gives **internal log notes on `crm.lead` records (opportunities and leads)** only, no messages, no filed e-mails, no notifications: `search`, `search_read`, `search_count`, `fields_get`; every domain (keyword or positional) a plain conjunction (leaves and `'&'`, no `'|'`/`'!'`) with `['model', '=', 'crm.lead']` and `['res_id', '=', <id>]` or `['res_id', 'in', [<ids>]]` (`domain_not_allowed` otherwise); the plugin appends `['message_type', '=', 'comment']` and `['subtype_id', '=', <mail.mt_note>]` (resolved by xmlid with `ir.model.data.check_object_reference('mail', 'mt_note')`, which the sales user may call, never a fixed id; unresolvable ⇒ nothing is read) to every domain sent to Odoo, so `search_count` counts notes and text and author of other messages never leave Odoo; a leaf on `message_type` other than `= 'comment'` and any leaf on `subtype_id` are refused; `search_read` also reads `model`, `message_type`, `subtype_id` and drops every row that is not a note of a `crm.lead` (second line), returning only the fields asked for; `fields` required and limited to `id`, `date`, `body`, `subtype_id`, `message_type`, `author_id`, `model`, `res_id`; domain and `order` limited to `id`, `date`, `model`, `res_id`, `message_type` (a filter or sort on `body` or `author_id` would answer questions about them over `search_count` or the row order without reading them); no dotted paths; no `read` (ids name messages of any model); rows of another model and other keys are dropped; no entity refs. PII annotations for `partner_id`, `user_id`, `contact_name`, `email_from`, `email`, `phone`, `mobile`, `author_id` (not `body`, see "Note texts" below) |
| `odoo_crm_propose_opportunity` | `odoo_crm_writes_enabled` on **and** the guard passes at activation | validates `name`, `partner_id`, `expected_revenue`, `date_deadline`, `description` (nothing else), reads the partner and up to five open duplicates, stores a draft, returns the preview. Writes nothing |
| `odoo_crm_propose_note` | as above | validates `lead_id`, `text`, reads the lead, stores a draft with the exact body (text + "— erfasst für …" line), returns the preview. Writes nothing |
| `odoo_crm_confirm` | as above | no arguments. Executes the open draft of the same key, not in the turn that proposed it, after the live guard check; answers with what was written (id, link, fields) |
| `odoo_crm_discard` | as above | no arguments. Drops the open draft of the key |

No `query_graph` in this toolkit: the knowledge graph mirrors the main
connection's database, which need not be the CRM's.

**Read results of `odoo_execute` (CRM scope, E2E finding B7).** `search_read`
and `read` results are made readable before they leave the plugin; accounting
and HR results are not touched:

| Odoo sends | The agent gets |
|---|---|
| `false` in a field that is not `boolean` (`contact_name: false`, `date_deadline: false`) | `null`; a `boolean` field keeps `false`, a field whose type is unknown keeps its value |
| a many2one pair `partner_id: [14, "Azure Interior"]` | the name in the field's own column and the id in `<field>_id`: `partner_id: "Azure Interior"`, `partner_id_id: 14`; unset: `null` in both; a record that has a field `<field>_id` already keeps the pair. `with_ids: false` in the request leaves the `<field>_id` columns out: the name only (see below) |
| an `html` field (`mail.message.body`, `crm.lead.description`) | plain text: paragraphs, block elements and `<br>` become line breaks, list items `- `, tags (script and style with their content) and comments removed, entities decoded. One linear scan, nothing fetched; broken HTML gives text |

The types come from `fields_get` (once per model, in the response cache, the
same cache line as `odoo.schema@1`); `mail.message` uses its fixed types,
without a request. A failing `fields_get` leaves the values as Odoo sent them.
Every column Odoo returned keeps its name and field, so `non_personal_fields`
entries such as `odoo_crm_execute:crm.lead/stage_id` and
`odoo_crm_execute:mail.message/body` still match. The declared many2one paths
name the label column, with the id column as dedup key (`[].partner_id`,
`[].partner_id_id`); in a domain or `fields` the agent names the field itself
(`['partner_id', '=', 14]`), the `_id` column exists in results only. As a bare
name a one-word value could pass the shield's classifier in clear where the
pair was masked, so the person-bearing many2one fields of the CRM models are
declared (`partner_id`, `user_id`, `commercial_partner_id`, `parent_id`,
`default_user_id`, `partner_assigned_id`, `author_id`, `create_uid`,
`write_uid`, `activity_user_id`), plus `referred` and `email_cc`. A table built from the result (`deliver_data`) shows
names, not `[id, name]` pairs.

**Tables (`deliver_data`, E2E finding B15).** The kernel builds a table's
columns from the JSON keys of the rows (`columnsOf` and `toTableData`,
`kernel/src/triggers/dataActions.ts`): the column head is the key, and a
tool cannot hand over labels or hide a column. Every `<field>_id` column would
therefore show up next to its name column (`partner_id` = name,
`partner_id_id` = number). `odoo_execute` in the CRM scope takes the optional
boolean `with_ids` for `search_read` and `read`; the tool description tells the
model to pass `with_ids: false` when it shows the result as a table. Then each
many2one field is one column holding the name (`null` when unset) and no
`<field>_id` column exists. The default is `true` (unchanged result, the model
keeps the ids for its next query); it is not part of the Odoo request, the
response cache or the domain checks, and the other scopes do not know it.
Nothing else moves: the column names are still Odoo's field names, so the
declared `piiFields` and the administrator's `non_personal_fields` entries
(`odoo_crm_execute:crm.lead/stage_id`, `…:crm.stage/name`, `…:crm.lead/team_id`,
`…:mail.message/body`) match as before. The kernel's Privacy Shield (v4) masks
by the declared label column; the `idPath` of the declaration names the id
column and stays as declared. A readable column head (`Kunde` instead of
`partner_id`) needs a label mapping in the kernel's table; that is not part
of this plugin.

**What is written (ADR 0421 §1).** W1: `crm.lead` `create` with
`type = opportunity`, `user_id = false`, `tag_ids = [(6, 0, [<idaria tag>])]`,
no `stage_id` (Odoo's first stage), then a log note "Angelegt durch idaria,
erfasst für <person>." W2: `message_post` on one `crm.lead` with
`subtype_xmlid = mail.mt_note`, `message_type = comment`, no `partner_ids`, no
attachments. Nothing else: no `write`, `unlink`, `action_*`, no
`mail.mt_comment`, no create on another model. The tag `idaria` must exist in
Odoo; the plugin never creates it (`crm_tag_missing`).

**Draft key and turn rules (§2–§4).** Key = `agentSlug`, `channelType`,
`chatId` (empty in a web chat without one), `callerPrincipalId`. The
call context handed in must equal the one the kernel's `turnContext` service
states for the turn (`crm_context_mismatch` otherwise); turn id and the
unattended mark come from `turnContext` only (manifest
`optional_requires: turnContext@1`); a placeholder turn id
(`turnIdIsPlaceholder`, the web chat's outer scope) counts as none. Refused: no `turnContext`
(`crm_no_turn_context`), no turn id, unattended turn, no agent or caller
principal (`crm_no_caller`, e.g. a consulted web-chat turn), confirm in the
proposing turn (`crm_same_turn`). One open draft per key, 15 minutes, used
once, process memory only.

**Write-target guard (§7).** Checked before every write request against the
live settings: `odoo_crm_writes_enabled` on; `odoo_crm_write_hosts` (comma or
whitespace separated, exact host or IP, optional `:port`, no wildcards) not
empty and naming the CRM host; in test mode (all entries local: `localhost`,
`127.0.0.0/8`, `::1`, `host.docker.internal`, a name without a dot) the CRM
host must differ from the `odoo_url` host (loopback aliases such as `localhost`,
`127.0.0.1`, `::1` and `host.docker.internal` count as one host); the CRM URL must still be the one
the plugin was activated with. Requests use `redirect: 'manual'`; a redirect
answer is a failed write. A sent request is never retried.

**Results.** The Privacy Shield masks whole columns, never one cell, and
applies declared `piiFields` to the columns of a top-level array of rows or of
one object. A preview is therefore a **field list** (E2E finding B11; one wide
row was a table of 15 columns, unreadable in a Teams thread): a top-level
array of rows `{ feld, wert, name }`, in a fixed order. `name` holds every
person's and Odoo name (customer, the log note or last line naming the person
it is recorded for, the lead's name, duplicate titles with their customer) and
is the one declared column (`[].name`, PERSON). `feld` and `wert` hold labels,
plugin-made values (target, fixed parts, status, next step) and the values the
model passed in itself, after the kernel restored surrogates, so they can hold real
names (title, revenue, date, description, note text); the
detectors still check `wert`. A row without a value in a column leaves the key
out (rendered "—"); an unset value (no customer, no revenue, Odoo's `false`)
has no row; a revenue of `0` stays.

| Tool | Rows (`feld`: `wert` / `name`) |
|---|---|
| propose opportunity | Vorgang, Ziel (`host · database`), Titel, Kunde (`ID 14` / name), Erwarteter Umsatz, Abschluss bis, Beschreibung, Typ (Verkaufschance), Stufe (erste Stufe in Odoo), Verkäufer (keiner), Tag (`idaria`), Log-Notiz (interne Notiz, keine Mail / the exact text "Angelegt durch idaria, erfasst für …"), Mögliche Dubletten (count), per duplicate Mögliche Dublette (`#22 · Proposition · 12000` / `Website-Relaunch · Azure Interior`), then the closing rows |
| propose note | Vorgang, Ziel, Chance (`#48` / lead name), Kunde (– / name), Notiztext, Letzte Zeile (– / "— erfasst für … (idaria)"), then the closing rows |
| closing rows | Status (Entwurf, noch nichts geschrieben), Vorheriger Entwurf (ersetzt; only when it replaced one), Gültig bis (ISO time), Nächster Schritt |
| confirm | one flat row: `status: 'written'`, `operation`, `record_model`, `record_id`, `record_url`, the written fields (`name`, `partner`, `partner_id`, … or `lead_name`, `lead_partner`, `message_id`, `note_text`), `recorded_for`, for W1 `log_note_id` / `log_note_failed` / `log_note_message` |

A refusal of any tool is one object `{ ok: false, code, message }`. Declared
PII: `name` of the previews; `partner`, `lead_partner`, `recorded_for` of
confirm.

**Columns proposed as not personal (ADR 0430, since 0.10.0).** Each write tool
carries `nonPersonalFields` (`CRM_NON_PERSONAL_FIELDS`), 14 columns whose every
value is a constant of the plugin:

| Tool | Columns |
|---|---|
| `odoo_crm_propose_opportunity` | `feld`, `code`, `message` |
| `odoo_crm_propose_note` | `feld`, `code`, `message` |
| `odoo_crm_confirm` | `status`, `operation`, `record_model`, `code`, `message` |
| `odoo_crm_discard` | `status`, `code`, `message` |

`wert` is **not** proposed: next to plugin-made values it holds the title, the
description and the note text, which can name a person. The shield clears whole
columns, so clearing `wert` clears these texts too. Names are never proposed;
`name`, `partner`, `lead_partner` and `recorded_for` are declared as PII, and a
declaration wins over an entry.

The consumer plugin passes `nonPersonalFields` to `ctx.tools.register`
(`ToolRegistrationOptions.nonPersonalFields`, plugin-api 1.127.0, kernel
v0.289.0). This package only carries the list on the tool, so its own
`compat.core` is unchanged; a consumer that does not pass it on registers the
tools as before. The kernel's Privacy Shield never reads the list as an effect:
a proposed column stays masked, and the model cannot read its own refusal
codes, until the administrator takes the proposal over on **Privacy → Fields** for
the registering plugin in one step (accept: one scoped entry
`<tool>:-/<column>` per listed field, one audit row each naming the plugin,
undoable while it is the latest batch). Skipped with a reason: fields rated
`personal`, fields a name detector flagged (`detector_hit`: confirm those one
by one), fields the setting already covers, fields an administrator decided on before.
A column that a later plugin version no longer declares keeps its entry and
shows `declaration_withdrawn` until the administrator confirms or reverts it.

A take-over covers only columns the page lists: the tool has returned the
column while it was masked, and the classification has run since (on plugin
activation, every six hours, or on demand). `code` and `message` come with a
refusal only, so they are listed after the tool's first refusal and may need a
second take-over.

On an older kernel, or while the consumer plugin does not pass the list on, the
administrator types the entries of the table (`<tool>:-/<column>`) into
`non_personal_fields`, as a transition. They apply from the next turn and need
no confirmation on the page; a column cleared this way before the page listed
it stays off the page. Entries typed before stay in force. To replace them by
an audited take-over, remove them, let the tools return the columns masked, let
the classification run and take the proposal over. Entries for `odoo_host` and `database` of
`odoo_crm_confirm` and for `status`, `operation`, `odoo_host`, `database`,
`fixed_*` and `next_step` of the two propose tools match nothing and can be
removed. Remove an entry for `wert` set by hand as well: title, description and note text appear in `wert` with real names once the kernel has restored the surrogates, and ADR 0429 releases only `odoo_crm_execute:mail.message/body`. The note text
`odoo_crm_execute:mail.message/body` is not part of a take-over: it needs the
explicit release below.

**"Erfasst für" (`recorded_for`).** The display name the channel stated for the
turn (`callerUserRef.displayName`; Teams states it), with line breaks and
control characters folded to spaces, at most 120 characters. Without one, a
neutral phrase that names the channel: "eine Person im Web-Chat von idaria"
(`http`, the web chat states no name in kernel v0.277.3), "eine Person in
Microsoft Teams", otherwise "eine Person über idaria". The principal (a user
id) never goes into Odoo, the preview or the result; it stays in the log.
Text is sent as plain text: `description` (an Html field) is escaped with line
breaks as `<br>`; a note body is escaped by Odoo 17+ itself and by the plugin on
older or unknown versions.

Refusal: `{ ok: false, code, message }` with a stable `code` and a fixed
sentence (ADR 0406). The log has one line per proposed, executed, refused,
expired and discarded write (agent, principal, operation, record id, host; a
refused or expired line carries `record=` and `host=` of the draft where one is
known and `-` otherwise, and an opportunity has no record id before it is
written) and, for a failure, the error class (`odoo.exceptions.AccessError`), never Odoo's
message text, field values or note text.

### Odoo rights of the CRM user

A dedicated technical Odoo user (e.g. "idaria CRM"), API key under
**Profile → Account Security → New API Key**:

| Area | Right |
|---|---|
| Sales | **User: All Documents** (*Vertrieb: Benutzer – Alle Dokumente*) |
| Everything else | none: no Administration, no Accounting/Invoicing, no Employees/HR |

Its rights are the second bound beneath the plugin's allowlist. In Odoo,
created opportunities and notes show this user as author; the note names the
person it was recorded for. Create the CRM tag **`idaria`** once (CRM →
Configuration → Tags).

### Privacy classification

`crm.lead` is a person model in the kernel's catalogue. E-mail and phone
fields are annotated as personal on every CRM result. Candidates for the
administrator's `non_personal_fields` (ADR 0091) on `crm.lead`: `stage_id`,
`expected_revenue`, `probability`, `date_deadline`, `tag_ids`, `team_id`.

#### Note texts (`mail.message.body`, ADR 0429)

The CRM agent may read and summarise the internal log notes on `crm.lead`
records (opportunities and leads) (decision Marcel, 2026-12-08; ADR 0429). Messages to followers and
e-mails filed in the chatter are not readable (see the scope above). The plugin therefore does **not** declare
`body` as PII: a declared field is masked whatever the administrator lists. The
author (`author_id`) stays declared. Without an administrator entry the Privacy
Shield still masks the note text as free text; to let it through, add this
line to the Privacy Shield's setting `non_personal_fields`:

```
odoo_crm_execute:mail.message/body
```

| Part | Value | Why exactly this |
|---|---|---|
| source | `odoo_crm_execute` | the name agent-odoo-crm registers the toolkit's `odoo_execute` under; the shield keys on the registered tool name |
| scope | `mail.message` | for a tool named `odoo_*` the shield takes the scope from the call's input `model` (Privacy Shield `scopeOf`) |
| field | `body` | the column of the `search_read` rows |

Administrator steps depend on the kernel (ADR 0430, ADR 0429).

**Kernel v0.289.0 and later: release on the page, do not type the entry.**
The kernel's catalogue lists `mail.message` as a person model, so the field
`body` is rated `personal`: it is never suggested, never auto-approved and
never part of a take-over of the plugin's proposals, and a plain confirm is
refused (409 `action_not_allowed`, `overridable: true`). Order matters:

1. Let the agent **read a note once** (a `search_read` on `mail.message` of a
   `crm.lead`) while `body` is still masked.
2. Let the classification **recompute** (on plugin activation, every six
   hours, or on demand). The field `odoo_crm_execute:mail.message/body` is
   listed on **Privacy → Fields** only after that.
3. On **Privacy → Fields**, choose **Trotzdem freigeben** (*release anyway*;
   `confirm` with `override: true`) for `body` of `mail.message`, and confirm
   the warning. This one step writes exactly the scoped entry above, records
   the decision with the basis `admin_override` and the audit row
   `privacy.field_override`, and shows the field as `confirmed`. If the
   field's fingerprint changes later, the page shows a conflict
   (`confirmed_conflict`), which is confirmed again.

A typed entry keeps the field **off** the page: a read under an entry that
already clears `body` adds no row, so the page never lists it and there is no
override and no audit row that names the field. On a kernel from v0.289.0 do
not type the entry.

**Older kernel (before v0.289.0): entry plus confirm, as a transition.**

1. Add the line above to `non_personal_fields`.
2. On the page **Privacy → Fields**, **confirm** the field `body` of
   `mail.message`. Because the kernel's catalogue rates it personal, the page
   shows it as a conflict (`confirmed_conflict`) after step 1. The confirm
   leaves the setting as it is and writes an audit entry
   (`privacy.field_classification`) that names the field, with status
   `confirmed`. Without step 2 the audit log only records that the Privacy
   Shield's configuration changed.

Removing the entry (ADR 0429) masks `body` again from the next turn. It is
**not retroactive**: what was already read stays in the chat history,
in answers already given and in memory.

It clears `body` of this tool and model only: not another tool, not another
model, not `author_id`. Bounds in kernel v0.277.3: the identity detector still
runs on every note of a result, and one e-mail address, phone number, IBAN,
postal address or ID number in any of them masks the whole `body` column of
that result; a manual entry is not removed by the automatic classification
(it revokes only its own approvals).

| Residual risk | Bound |
|---|---|
| Personal data in internal log notes (names, what a contact said, circumstances) goes to the model | internal log notes only (`mail.mt_note`, `comment`), never messages or e-mails; only of `crm.lead` records the CRM user may read, pinned by id; only after the operator's entry; identity data (e-mail, phone, IBAN, address, ID numbers) keeps the column masked; the agent's instructions name contact data from notes only when the question needs it; Odoo stays the record, memory holds references only |

## Consumption Pattern

Plugin must declare `@idaria/integration-odoo` in `manifest.yaml`'s
`depends_on`. Then in `activate()`:

```typescript
import type { OdooClient, OdooResponseCache } from '@idaria/integration-odoo';

const odoo = ctx.services.get<OdooClient>('odoo.client');
if (!odoo) {
  throw new Error(
    'odoo.client unavailable — ensure depends_on includes ' +
    '"@idaria/integration-odoo" and the integration is installed/active',
  );
}

// Optional, for stable read-through caching:
const cache = ctx.services.get<OdooResponseCache>('odoo.cache');
```

`peerDependencies` in `package.json` must include
`"@idaria/integration-odoo": "*"` so the type import resolves.

## `OdooClient` API — verbatim

```typescript
class OdooClient {
  // Server-cached UID. First call authenticates, subsequent calls reuse.
  // Throws OdooClientError on auth failure.
  async getUid(): Promise<number>;

  // The database every call runs against. The configured `odoo_db`, or —
  // when the setup left it empty — the first database Odoo lists at
  // `/web/database/list` (looked up once, then cached). Throws
  // OdooClientError when the list is empty or the server does not publish
  // it (`list_db = False`); that error is never an auth rejection.
  async getDb(): Promise<string>;

  // Single execute_kw call. THIS is the only method you call for reads/writes.
  // The client wraps this in a UID-aware retry on session-error.
  async execute(req: OdooExecuteRequest): Promise<unknown>;

  // Force a fresh UID on the next call (rarely needed; the retry-loop in
  // `execute()` already invalidates on 401/session_invalid).
  invalidateSession(): void;
}

interface OdooExecuteRequest {
  model: string;          // e.g. 'hr.employee', 'res.partner', 'account.move'
  method: string;         // 'search_read' | 'read' | 'search' | 'search_count' |
                          // 'read_group' | 'write' | 'create' | 'unlink' | …
  positionalArgs: unknown[]; // shape depends on `method` — see snippets below
  kwargs: Record<string, unknown>; // limit, offset, fields (for search-only), context, …
}
```

**Errors** raised as `OdooClientError`:

```typescript
class OdooClientError extends Error {
  readonly status: number;          // upstream HTTP status when known
  readonly upstreamBody?: string;   // truncated upstream body
  // Set ONLY when Odoo explicitly refused the login and API key:
  // "protocol_auth_failure" (authenticate → false) or "http_401".
  // 5xx, timeouts and network errors never carry it.
  readonly authRejection?: "protocol_auth_failure" | "http_401";
}
```

An auth rejection on the shared client is also reported by this integration
itself through `ctx.status` (idaria#1453), so the store badge and the tool
gate show a revoked key without a chat turn. Consumers do not need to report
it again.

## Concrete Snippets

### Read active employees (HR)

```typescript
const rows = await odoo.execute({
  model: 'hr.employee',
  method: 'search_read',
  // positionalArgs[0] = domain (filter), positionalArgs[1] = fields-projection
  positionalArgs: [[['active', '=', true]], ['id', 'name', 'work_email']],
  kwargs: { limit: 200, order: 'name asc' },
}) as Array<{ id: number; name: string; work_email: string | false }>;
```

### Read posted invoices (Accounting)

```typescript
const invoices = await odoo.execute({
  model: 'account.move',
  method: 'search_read',
  positionalArgs: [
    [['move_type', '=', 'out_invoice'], ['state', '=', 'posted']],
    ['id', 'name', 'partner_id', 'amount_total', 'invoice_date'],
  ],
  kwargs: { limit: 50, order: 'invoice_date desc' },
}) as Array<unknown>;
```

### Read by ids

```typescript
const employees = await odoo.execute({
  model: 'hr.employee',
  method: 'read',
  // positionalArgs[0] = ids, positionalArgs[1] = fields
  positionalArgs: [[7, 12, 19], ['id', 'name', 'department_id']],
  kwargs: {},
}) as Array<unknown>;
```

### Aggregations

```typescript
const groups = await odoo.execute({
  model: 'account.move',
  method: 'read_group',
  // positionalArgs: [domain, measures, groupby]
  positionalArgs: [
    [['state', '=', 'posted']],
    ['amount_total:sum'],
    ['partner_id'],
  ],
  kwargs: { lazy: false, limit: 100 },
}) as Array<unknown>;
```

## Was NICHT geht

- ❌ **`odoo.execute_kw('hr.employee', 'search_read', ...)`** — the `OdooClient`
  has NO method called `execute_kw`. `execute_kw` is the upstream Odoo JSON-RPC
  method-name, used INTERNALLY by the client. Always call `odoo.execute({...})`.
- ❌ **`odoo.searchRead(...)` / `odoo.read(...)`** — no such convenience methods.
  Everything goes through `execute({model, method, positionalArgs, kwargs})`.
- ❌ **Don't construct `OdooClient` yourself** — the integration plugin owns
  authentication and secret rotation. Always consume via
  `ctx.services.get<OdooClient>('odoo.client')`.
- ❌ **Don't `getUid()` then call execute manually** — `execute()` calls
  `getUid()` itself and refreshes on session-error. Calling `getUid()` first
  just doubles the round-trip on cold start.

## `OdooResponseCache` — when to use

Optional read-through cache for **stable** models (chart of accounts,
journals, departments, currencies). The cache list (`CACHEABLE`) is
maintained inside the integration plugin; treat it as opaque.

```typescript
import type { CacheLookupKey } from '@idaria/integration-odoo';

const cache = ctx.services.get<OdooResponseCache>('odoo.cache');
const key: CacheLookupKey = {
  model: 'hr.department',
  method: 'search_read',
  positionalArgs: [[]],
  kwargs: { fields: ['id', 'name'] },
};
let result = cache?.get(key);
if (result === undefined) {
  result = await odoo.execute({ ...key });
  cache?.put(key, result);
}
```

Stale data tolerance: 5 minutes. For volatile data (employee assignments,
WIP transactions, real-time stock), bypass the cache.

## Reference implementations

- `middleware/packages/harness-orchestrator/src/odooSubAgent.ts` — kernel-side
  Odoo helper, uses `OdooClient` + `OdooResponseCache` heavily.
- `middleware/src/plugins/builder/tools/composeFixPrompt.ts` — `enrich_company`
  consumer that reads `odoo.enrich`.

## Versioning

API additions are non-breaking; adding new methods to `OdooClient` does NOT
require `peerDependencies` bumps. Renames or signature changes in
`OdooExecuteRequest` are major-version events — check this file's git-blame
when in doubt.
