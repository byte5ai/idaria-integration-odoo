# Changelog

## 0.11.0

### Kernel code names (kernel 2.x)

- Breaking (0.11.0): follows the kernel's glossary code names (byte5ai/idaria#2978). `compat.core` is `>=2.6.0 <3.0`, so this version installs only on idaria kernel 2.x; a 1.x kernel refuses it. Builds against `@idaria/plugin-api` 2.6.0 (exact devDependency). The toolkit type `LocalSubAgentTool` is `LocalHelperTool`. The CRM tools read the chat from `NativeToolCallContext.chatId` (was `conversationId`); the draft key is built from the same values as before, so open drafts stay reachable. Comments name `@idaria/fact-check` and the Privacy Shield. Tools, services and behaviour are unchanged.

### Texts use the glossary words

- README, `INTEGRATION.md`, manifest texts and code comments use the words of the binding glossary of 2026-12-08 (`docs/terminology.md` in byte5ai/idaria): administrator, helper, capability plugin, agent, kernel, chat, Privacy Shield, model, Wissensgraph, Nutzer, idaria Admin, idaria Hub.
- Visible changes: the plugin's display name is "Odoo Integration" (was "Odoo Connector"); the setup guide and field help say "integration" / "Integration" and "idaria Admin"; the CRM tool descriptions and the refusal `crm_no_open_draft` say "in this chat"; the German texts of `enrich_company` say "Wissensgraph" and "Nutzer". Code names, manifest keys, refusal codes and service names are unchanged.

## 0.10.1

Same requirements as 0.9.0 (`compat.core >=1.121.0 <2.0`).

### Refused and expired CRM writes log record and host; HR models get the HR pointer (idaria#2850, idaria#2866; ADR 0421, ADR 0440)

- A refused or expired CRM write line now carries `record=` and `host=` like an executed one: the lead and the host of the draft where a draft is known (same-turn confirm, expired draft, connection changed after the proposal), `-` otherwise (no open draft, no caller, target refused before a draft exists). An opportunity has no record id before it is written, so its draft logs `record=-` with its host. The `code=` stays last.
- `odoo_execute` in the accounting and CRM toolkits refuses an HR model (every `hr.*` model and the HR whitelist) with `hr_model_not_available` and a pointer to the Odoo HR tools, like the generic tools and the `odoo.client` facade, instead of `model_not_allowed` with the scope's whitelist. It still refuses before any request; the HR toolkit is unchanged.

## 0.10.0

Same requirements as 0.9.0 (`compat.core >=1.121.0 <2.0`).

### The CRM write tools propose their structural columns as not personal (#36; ADR 0430)

- `OdooCrmTool` has the optional `nonPersonalFields`; the four write tools set it (`CRM_NON_PERSONAL_FIELDS`): `feld`, `code`, `message` (both propose tools), `status`, `operation`, `record_model`, `code`, `message` (`odoo_crm_confirm`), `status`, `code`, `message` (`odoo_crm_discard`). Every value of these columns is a constant of the plugin.
- A proposal changes nothing by itself: the columns stay masked until the operator takes them over on Privacy → Fields. It reaches that page once the plugin that registers the tools (`@idaria/agent-odoo-crm`) passes the list to `ctx.tools.register`, which needs plugin-api 1.127.0 there (kernel v0.289.0), and for each column once a result has shown it masked. Until then nothing changes and typed entries keep working.
- Not proposed: `wert` of the previews. It also holds the title, the description and the note text, and the shield clears whole columns. An operator who listed `wert` before should remove that entry: title, description and note text appear in `wert` with real names once the kernel has restored the surrogates, and ADR 0429 releases only `odoo_crm_execute:mail.message/body`.
- `INTEGRATION.md`: `odoo_host` and `database` are no longer listed for `odoo_crm_confirm`; its result has no such columns.

## 0.9.3

Same requirements as 0.9.0 (`compat.core >=1.121.0 <2.0`).

### HR-scope reads leave no entity refs in the knowledge graph (#33, #34; ADR 0424, ADR 0440)

- Reads in the HR scope (`odoo.agentToolkit.hr`, `odoo.executeTool.hr`, used by `@idaria/agent-odoo-hr` behind `hr.records`) no longer publish entity refs. Before, a `search`, `read` or `search_read` there added an `OdooEntity` node for each record (with its id; for `read` and `search_read` also its name) and a `CAPTURED` edge from the turn to the shared knowledge graph, which is not partitioned by access scope.
- The rule covers the whole HR scope, not only single models: every model in it holds HR records. A cached HR answer publishes none either. The directory data the entity sync writes for employees and departments (ADR 0440 point 6) is unchanged, and so are entity refs from the accounting and CRM scopes.
- Nodes and edges that HR-scope reads wrote before 0.9.3 stay until they are removed, per instance. Remove the `odoo` nodes of HR models other than `hr.employee` and `hr.department`, and every `CAPTURED` edge from a turn to a node of an HR model. Where the entity sync is on, keep the `hr.employee` and `hr.department` nodes: the sync writes the same nodes. Where it is off, remove them as well. This is not the cleanup step of the 0.9.0 rollout, which removed synced accounts, journals and contacts.

## 0.9.2

Same requirements as 0.9.0 (`compat.core >=1.121.0 <2.0`).

### `odoo_query` declares its person fields (#22)

- `odoo_query` registers with `piiFields`: the declarations of `odoo_execute` in the scopes it reads (accounting), under `records[]` (`records[].partner_id[1]`, `records[].email` …). The privacy shield masks these columns whatever an operator's `non_personal_fields` entry says, as for `odoo_execute`.
- An answer over 40,000 characters keeps its leading records whole and stays valid JSON: `count` is the number returned, `total` the number read, `truncated` is true. It used to be cut as text, so it was no longer JSON and no declaration could apply. `odoo_describe` shortens its field list the same way.
- Further person fields declared for `odoo_execute` and `odoo_query` in the accounting scope (privacy review): `parent_id`, `partner_shipping_id`, `email_formatted`, `email_normalized`, `phone_sanitized`, `contact_address`, `contact_address_complete`, `commercial_company_name`, `company_name`.
- A bare `name` stays undeclared: it is a person on `res.partner` and an account or journal label elsewhere. Clear it only with a scoped entry (`odoo_query:account.account/name`); a legacy entry (`odoo_query:name`, `name`) would clear partner names too.
- Found alongside: the kernel's fast-lane hand-off cuts tool output as text as well (byte5ai/idaria#2704).

### `query_graph`: undeclared synced fields stay masked (#23)

- Only the fields the entity sync writes are columns of their own, per model, each declared or reviewed as not personal. Any other field on a graph node (one a later sync adds, or another writer puts there) goes into the object column `otherFields`, which is declared: it stays masked and no operator entry clears it. Today's sync writes no such field, so answers for the nodes it writes do not change.

## 0.9.1

Same requirements as 0.9.0 (`compat.core >=1.121.0 <2.0`).

### CRM read results as a table, release path of ADR 0429 / 0430 (documentation)

- `odoo_execute` in the CRM scope takes the optional boolean `with_ids` for `search_read` and `read` (E2E finding B15). `false` leaves the `<field>_id` columns of many2one fields out, so a table built with `deliver_data` has one column per field with the name only, not `partner_id` next to `partner_id_id`. Default `true`, result unchanged. Column names stay Odoo's field names: `piiFields` and the operator's `non_personal_fields` entries match as before. The tool description tells the model to pass `with_ids: false` for a table. The column heads are the JSON keys of the rows because the kernel's table has no label mapping (`middleware/src/triggers/dataActions.ts`); readable heads are a kernel change.
- `INTEGRATION.md`: release path after ADR 0430 and ADR 0429. From kernel v0.289.0 the operator takes over a plugin's proposals for the structural columns on Privacy → Fields (this package declares none itself), and releases `odoo_crm_execute:mail.message/body` with "Trotzdem freigeben" (first read a note, let the classification recompute, then release; a typed entry keeps the field off the page). On an older kernel: entry plus confirm as a transition.

## 0.9.0

Requires idaria core **v0.276.0** or newer (`compat.core >=1.121.0 <2.0`, ADR 0405). Contains the CRM scope (ADR 0421), #16 and the changes below.

### Field paths follow their target model in every scope

- Every scope follows a dotted path by the model each relation points to. In the HR scope a path runs through HR models and names only who a record is anywhere else; in the CRM scope it runs through CRM models, names users and other models only by who they are; in the accounting scope it runs into the records the accounting filter narrows only along relations that filter holds. Messages, attachments, bank accounts and payslips are not reachable through a path in any scope.
- HR red lines also cover fields named like pay (`*wage*`, `salary_*`, `*_yearly_cost*`, `hourly_cost`), localized personnel fields (`l10n_*`) and, on Odoo 16, the employee's private `phone`. `hr.contract` is read by its frame only (an allow-list: dates, state, type, employee, department, job, company, calendar).
- Each read method takes a fixed set of keyword arguments in every scope; `context` carries only `lang`, `tz` and `active_test`.
- A relation at the end of a path follows the same rules: a closed model is refused in domains, `fields`, `groupby` and `order`; a relation the scope names only by who the record is takes record ids (or `True`/`False`) in a domain, not a text. Read results keep only the id of a many2one into a closed model. A path has at most six fields, and every request reads the schema of its model first (a request whose schema cannot be read is refused).
- In the HR scope `read_group` needs its `fields`. Identity documents and permits (`id_card`, `driving_license`, `has_work_permit`, `visa_no`) are red lines.
- `read` and `search_read` read the schema of their model before the request, also without `fields` or a domain; without it nothing is read. Properties fields are not readable through these scopes and are left out of results.
- On a record named only by who it is, a domain filters on `name` (or `id`), not on `display_name`, which searches further fields on some models. The same holds for a domain or `order` on `res.users` in the CRM scope; `display_name` stays readable in `fields`.
- The accounting scope leaves out journal items of an entry with a private employee contact, also when the item names another partner. The analytic line's journal item field is read from the schema.
- Timesheet lines (analytic lines that name an employee) are not part of the accounting scope; HR reads them through `@idaria/agent-odoo-hr`.
- Payments to and from employees are not part of the accounting scope: entries in a bank or cash journal that name an employee's work contact (Odoo 17+) or the partner of an employee's user, with their items and payments.
- The accounting scope neither names nor returns totals Odoo computes over every journal item: a partner's `credit`, `debit` and `total_*` fields and a cost centre's `balance`, `debit` and `credit`. Sums come from `read_group` over the items the scope reads.
- Employees' contacts are read through the employees (`user_id`, `work_contact_id`) and their users' partners. Whether the HR app is installed is read from the employee schema, with `ir.model` as a cross-check only when that fails. When it cannot be told, or employees' work contacts are not readable (Odoo 17+ without the field in the schema), accounting reads are refused and the plugin page shows a notice; it clears with the next successful lookup. On Odoo 16 and older the technical user needs read rights on employees.
- Setup guide and README: on Odoo 17 and later, a contact that served as an employee's private address before the upgrade is not recognised as such; clear its address, phone and e-mail, then merge it into the employee's work contact as an administrator.
- Analytic lines of a journal item in a payroll entry are left out of the accounting scope whatever their account.
- Countries and states (`res.country`, `res.country.state`) are readable in the accounting and CRM scopes, currencies (`res.currency`) in the CRM scope as well: master data without personal data, so a path such as `partner_id.country_id.code` works.

### HR red lines on every path of a request

- In the HR scope the red-line fields (pay, identity and bank data, private and emergency contact data, attendance credentials) are refused wherever a request names them: domain, `fields`, `groupby`, aggregates (`alias:agg(field)`, `field:agg`) and `order`, also behind a relation (`contract_id.wage`) and behind the private address partner (Odoo 16 and older) beyond who it is. Fields named `private_*` or `emergency_*` count as red lines and are dropped from results as well.
- The HR scope accepts the same request shape as the accounting and CRM scopes.

### Payroll accounts and private employee contacts are not part of the accounting scope (ADR 0424)

- Payroll accounts, payroll journals and private employee contacts are not part of the accounting scope. The generic tools, the accounting toolkit and the `odoo.client` facade leave out these accounts and journals, every journal entry in a payroll journal or with a line on a payroll account (with its lines and payments), and private employee contacts (Odoo 16 and older: partners of type `private` and employee home addresses that serve as nothing else; from Odoo 17 on the private address belongs to the employee and work contacts stay). This holds for searches, counts and `read_group` sums, and for `read` by id. HR reads them through `@idaria/agent-odoo-hr`.
- New setup fields `odoo_payroll_accounts` (codes, prefixes such as `41*`, ranges such as `4100-4199`) and `odoo_payroll_journals` (journal codes). Payroll accounts and journals are also always recognised by name (German and English charts). The plugin page shows a setup notice while no codes are set, while an entry is not a code, or while the codes match nothing in Odoo.
- Odoo 16 and older: whether the HR app is installed is read from `ir.model`. A failed lookup is logged on the server; the tool answer stays neutral. `read_group` groups carry no `__domain`.
- When the accounting scope cannot determine which records it covers, it reads nothing (`accounting_filter_unavailable`). A path in the accounting scope follows a one2many or many2many relation into a narrowed model only for a journal entry's own lines.
- The entity sync leaves the same accounts, journals and contacts out of the knowledge graph.
- `compat.core` is unchanged.

### HR models only through the HR plugin (ADR 0424)

- The generic `odoo_query` / `odoo_describe` tools read the accounting scope only (`GENERIC_READ_SCOPES`); an HR model is answered with `hr_model_not_available` and a pointer to the Odoo HR tools, without a request to Odoo. `odoo.schema@1` names `odoo_query` as a reading tool for accounting models only.
- The accounting scope follows every dotted path by the model its relation points to (`fields_get`, response-cached): through accounting models freely, into any other model only to who it is (`id`, `name`, `display_name`). A path that leaves that, a relation that cannot be resolved, and a field named like private or personnel data are refused (`field_not_allowed`). Requests in the accounting scope have a fixed shape (`domain_not_allowed` otherwise): domains are lists of conditions with the comparison operators `=`, `!=`, `<`, `<=`, `>`, `>=`, `=?`, `(not) like`, `(not) ilike`, `(not) =like`, `(not) =ilike`, `(not) in`, `child_of`, `parent_of` and scalar values (or lists of them); `fields` are field names (in `read_group` also `field:agg` and `alias:agg(field)`), `groupby` is `field` or `field:granularity`, `order` / `orderby` is `field [asc|desc] [nulls first|last]`. Domains are read from `domain`, Odoo 16's `args` and the positional argument. This applies to the generic tools and the accounting toolkit.
- The CRM scope accepts the same request shape. Its name-only rule for users (`user_id.name`, not `user_id.login`) applies to `fields`, `groupby`, aggregates and `order` as well as to domains.
- `odoo.client` is resolved per consuming plugin (`perCallerService`, no new plugin-api). `@idaria/agent-odoo-hr` gets the full client. Every other consumer, the kernel included, gets a frozen read-only facade (`execute`, `version`, `getDb`, `getUid`, `checkCredentials`): `execute` takes a plain request, copies it, and runs it through the same allow-list as the generic tools (accounting models, read methods, the path rule above); `fields_get` answers for any model, schema only, red lines stripped. HR records throw `HrModelNotAvailableError` (`hr_model_not_available`), anything else outside the allow-list `OdooRequestNotAllowedError` (`odoo_request_not_allowed`), before a request leaves.
- `odoo.cache` is resolved per consuming plugin as well: each consumer gets a cache of its own, never the integration's.
- `odoo.agentToolkit.hr@1` and `odoo.executeTool.hr` stay published, so a `requires:` on them is met, but they resolve for `@idaria/agent-odoo-hr` only; for any other consumer the service is `undefined`.
- Bundled kernel consumers of `odoo.client` read HR records only through the HR plugin's scoped tool (kernel follow-up); until then they read none.
- `compat.core` is unchanged (`>=1.121.0`). Use together with `@idaria/agent-odoo-hr` 0.6.0, which serves HR data behind its access scopes. Until 0.6.0 is installed, `@idaria/agent-odoo-hr` 0.5.x serves its HR tools and pages without an access-scope check, as before.

### CRM scope and the CRM write path (ADR 0421)

- **New scope `crm`** (`src/odooCore.ts`): `crm.lead`, `crm.stage`, `crm.team`, `crm.tag`, `crm.lost.reason`, `mail.activity.type`, `res.partner`, `res.users`. Scopes may now overlap: `scopeForModel` picks the first scope in `SCOPE_ORDER` (accounting, hr, crm), so every model keeps the scope it had (`res.partner` stays `accounting`); `scopesForModel` lists all. Accounting/HR behaviour is unchanged (regression tests).
- **`res.users` is name-only:** `fields` must be named and limited to `id`, `name`, `display_name`; other fields in `fields`, the domain or `order`, and `read_group`, are refused (`field_not_allowed`), other keys are stripped from the answer.
- **Second, optional connection** `odoo_crm_url` / `odoo_crm_db` / `odoo_crm_login` / secret `odoo_crm_api_key` for a technical Odoo user with sales rights only. Without it nothing CRM is published. Outbound host `$config.odoo_crm_url`. Entity refs of CRM reads join the `odoo` system only when the CRM connection is the main connection's database. The generic `odoo_query` / `odoo_describe` keep to the main connection's scopes (accounting, hr). `odoo.schema@1` lists the `crm` models with the CRM connection, each model once, and describes them over it.
- **`odoo.agentToolkit.crm@1`** (`src/crm/`): `odoo_execute` (CRM scope, read-only, PII annotations for partner, salesperson, contact name, e-mail, phone, mobile) and, with `odoo_crm_writes_enabled` on (default **off**) and a guard that passes, `odoo_crm_propose_opportunity`, `odoo_crm_propose_note`, `odoo_crm_confirm`, `odoo_crm_discard`. No `query_graph`: the graph mirrors the main connection's database.
- **Drafts:** propose writes nothing; it validates the input, reads partner / lead and up to five open duplicates and stores a draft keyed by agent, channel type, conversation and caller principal (15 minutes, used once, process memory only). Confirm takes no arguments, is refused in the proposing turn, in an unattended turn, without a caller principal or without the kernel's `turnContext` (manifest `optional_requires: turnContext@1`, read defensively: any unexpected shape is a refusal), and when the handed call context differs from the kernel's.
- **Writes:** W1 `crm.lead` `create` with `type = opportunity`, `user_id = false`, tag `idaria`, no `stage_id`, fields `name`, `partner_id`, `expected_revenue`, `date_deadline`, `description` only, then a log note "erfasst für …". W2 `message_post` with `subtype_xmlid = mail.mt_note`, `message_type = comment`, no recipients. No `write`, `unlink`, `action_*`, `mail.mt_comment`, no create on another model: the tag `idaria` must exist in Odoo (`crm_tag_missing` otherwise).
- **Write-target guard** `odoo_crm_write_hosts` (comma separated host[:port], empty = no write; test mode when all entries are local, then the CRM host must differ from `odoo_url`'s host), checked before every write request against the live settings; `redirect: 'manual'`, a redirect is a failed write; a sent request is never retried.
- **A shortened `odoo_execute` result stays valid JSON** (all scopes): instead of cutting the JSON string at 60 000 characters, an array keeps its leading records and ends with one `{ _truncated: true, kept, total, … }` marker, an object (`fields_get`) its leading keys. The declared `piiFields` paths resolve on it again; before, a cut result reached the privacy shield as plain text and only the NER detectors saw it.
- **Security review (before release):** results are flat JSON (preview values as top-level columns; since B11 one row without a record array) so the declared `piiFields` apply, and the asking person's name is only in `recorded_for`; `description` goes to Odoo as escaped HTML with `<br>`, a note body is escaped by the plugin below Odoo 17 or on an unknown version; a placeholder turn id counts as none; `res.users` name-only also covers positional `order` and `user_id.<field>`-style traversals in CRM domains; logs carry error classes, never Odoo's message text; invalid `odoo_crm_write_hosts` entries are reported at activation; the write client is not exported; in test mode loopback aliases (`localhost`, `127.x`, `::1`, `host.docker.internal`) count as one host for the same-host block.
- Tool results carry a stable `code` and a fixed sentence (ADR 0406); one log line per proposed, executed, refused, expired and discarded write, without field values or note text.
- `INTEGRATION.md`: the toolkit contract, the Odoo rights of the CRM user (*Sales: User – All Documents*, nothing else) and the `non_personal_fields` candidates for `crm.lead`.
- **Findings of the end-to-end test on idaria-dev (before release):**
  - **B2 "erfasst für" names no user id.** The preview, the log note and the note footer named the web-chat caller as `user:<uuid>`. Now: the channel's display name (Teams), else a neutral phrase naming the channel ("eine Person im Web-Chat von idaria", "eine Person in Microsoft Teams", "eine Person über idaria"). Kernel v0.277.3 states no name for a web-chat turn; nothing beyond `NativeToolCallContext` is read, `compat.core` is unchanged. Line breaks and control characters of a name are folded to spaces; the name is cut at 120 code points, never inside a surrogate pair. The principal stays in the log only.
  - **B3 internal log notes are readable.** `mail.message` joins the CRM scope, read-only, for internal log notes on `crm.lead` records (opportunities and leads) only (no messages, no filed e-mails, no notifications): the plugin resolves `mail.mt_note` by xmlid (`ir.model.data.check_object_reference`, callable with sales rights; reading `ir.model.data` is not) and appends `message_type = 'comment'` and `subtype_id = <note>` to every domain it sends (unresolvable ⇒ nothing is read; own leaves on `subtype_id`, or on `message_type` other than `comment`, are refused), and `search_read` drops every row that is not a note as a second line. Otherwise pinned to `crm.lead`: `search`, `search_read`, `search_count`, `fields_get`; every domain must be a plain conjunction with `model = 'crm.lead'` and `res_id = <id>` / `in [<ids>]` (new refusal `domain_not_allowed`); `fields` limited to `id`, `date`, `body`, `subtype_id`, `message_type`, `author_id`, `model`, `res_id`; domain and `order` limited to `id`, `date`, `model`, `res_id`, `message_type`, so no filter or sort on `body` or `author_id` answers questions about them; no `read`, no `read_group`, no dotted paths; rows of another model are dropped; no entity refs. `author_id` is declared PII. `body` is deliberately not declared (decision Marcel, 2026-12-08, ADR 0429): the CRM agent may read and summarise notes once the operator lists `odoo_crm_execute:mail.message/body` in the privacy guard's `non_personal_fields`; until then the shield masks it, and an identity hit (e-mail, phone, IBAN, address, ID number) in any note still masks the column. After adding the entry the operator **confirms** the field on the page Privacy → Fields, which writes the audit entry naming the field (status `confirmed`). Removing the entry is not retroactive: what was already read stays in history, answers and memory. Steps, residual risk and bounds in `INTEGRATION.md` ("Note texts", ADR 0429).
  - **B7 no raw `false`.** Unset values (a lead without customer, an opportunity without revenue or date, a duplicate without stage) are left out of previews and results instead of showing as `false` / `null`.
  - **B7 readable CRM reads** (`src/crm/crmReadResult.ts`, `src/crm/htmlToPlainText.ts`). `search_read` / `read` results of the CRM scope: `false` in a field that is not `boolean` becomes `null` (a `boolean` keeps `false`, an unknown type its value); a many2one pair `[14, "Azure Interior"]` becomes the name in the field's column and the id in `<field>_id` (`partner_id_id: 14`), so a `deliver_data` table shows names; `html` fields (`mail.message.body`, `crm.lead.description`) become plain text (line breaks from paragraphs and `<br>`, tags and comments removed, entities decoded; a linear scan without a backtracking regex, nothing fetched, broken HTML gives text). Types from `fields_get` in the response cache (the cache line of `odoo.schema@1`, whose attribute list is now shared as `SCHEMA_FIELDS_GET_ATTRIBUTES`), fixed for `mail.message`; a failing `fields_get` leaves the values unchanged. Column names stay, so `non_personal_fields` entries (`odoo_crm_execute:crm.lead/stage_id`, `odoo_crm_execute:mail.message/body`) still match; the CRM many2one PII declarations name the label column (`[].partner_id`, id path `[].partner_id_id`). A pair was masked by the shield as `unknown`, a bare one-word name may not be, so the CRM declarations gain `parent_id`, `default_user_id`, `partner_assigned_id`, `referred` and `email_cc`. Accounting and HR are unchanged
  - **B11 the opportunity preview is one row.** The privacy shield expands an object with one record array into one row per record and copies every other column onto each, so the new opportunity was repeated in every duplicate row (a very wide table in Teams). The preview has no record array now: `duplicate_count` and `duplicates` (one line per duplicate: `#id name · customer · stage · revenue`, declared PII). `new_partner` / `partner` / `lead_partner` are names, with `new_partner_id` / `partner_id` beside them, instead of `[id, name]` pairs. The structural columns (`status`, `operation`, `odoo_host`, `database`, `fixed_*`, `next_step`, `record_model`, `code`, `message`) keep their names, so the 28 `non_personal_fields` entries still apply
  - **B11 the previews are a field list (Teams).** One row of 15 columns was unreadable in a Teams thread (~360 px). `odoo_crm_propose_opportunity` and `odoo_crm_propose_note` now return a top-level array of rows `{ feld, wert, name }` (label, value, a person's or Odoo name), which the privacy shield renders as a narrow table; each duplicate is one row. The shield masks whole columns, so every person's and Odoo name (customer, the person it is recorded for, the lead's name, duplicate titles) stands in `name`, the only declared column (`[].name`); labels, fixed parts and the model's own input stand in `feld` / `wert`. **Operator:** the `non_personal_fields` entries of the two propose tools become `<tool>:-/feld`, `<tool>:-/wert`, `<tool>:-/code`, `<tool>:-/message`; confirm and discard keep theirs (18 entries in all, list in `INTEGRATION.md`). Refusals and the confirm result keep their shape
  - **B14 resolved texts in the preview.** The log note and the note's last line show the resolved "erfasst für" text (name or neutral phrase, ADR 0429) instead of the `<recorded_for>` placeholder; the fixed values read in German (Verkaufschance, erste Stufe in Odoo, keiner, interne Notiz, keine Mail)


### Privacy: complete PII declarations (security review of agent-odoo-accounting#14)

- **`query_graph` declares `piiFields`.** Records of a person model (`res.partner`, `hr.employee`) now come back under `people` instead of `entities` (`{ model, count, people }`), so their `displayName` is declared PERSON without masking journal, account or department names. A node's synced fields are columns of the row now instead of a nested `extras` object (the privacy shield applies declarations to the columns of the one record array only): `email` / `workEmail` (EMAIL), `workPhone` (PHONE), `vat` (ORG label), a department's `managerName` (PERSON). The tool description names both answer shapes. This deliberately departs from the kernel copy (byte5ai/idaria#2545 removes that one).
- **Accounting declarations completed:** `commercial_partner_id`, `employee_id` (analytic lines), `partner_bank_id` (IBAN), `invoice_partner_display_name`, and the res.partner contact fields `email`, `phone`, `mobile`, `street`, `street2`.
- **HR declarations completed:** `parent_id`, `coach_id`, `leave_manager_id`, `first_approver_id`, `second_approver_id`, `hr_responsible_id`; hr.applicant `partner_id`, `candidate_id`, `partner_name`, `email_from`, `partner_phone`; hr.employee `work_email`, `work_phone`, `mobile_phone`. `parent_id` is also a department's parent department and is masked there as well (readability cost, no privacy cost).
- CRM declarations gain `commercial_partner_id`, `street`, `street2`, `partner_name` (ORG), `vat` (ORG).
- accounting and CRM also declare `zip` and `city` (ADDRESS).
- **HR red line gains `pin` and `barcode`** (attendance PIN, badge barcode): refused in a request and stripped from answers, like wages and bank data. Digits only, so no detector caught them before.
- All scopes declare the record authors and activity owners `create_uid`, `write_uid`, `activity_user_id`; HR also `work_contact_id`, accounting also `vat` (ORG).
- A source comment in `src/odooToolkit.ts` quoted a real employee name from a past incident; it now uses the fictitious name "Matthias Bärwald", as in the core. The git history is unchanged (agreed with the factory).

### TLS trust per host and a declared request budget (#16)

- **`odoo_insecure_tls` help text** now points to the kernel's per-plugin TLS trust (ADR 0395, byte5ai/idaria#2381): for an Odoo with a private CA or a self-signed certificate the operator opens the plugin in the operator UI, section "TLS trust", chooses the Odoo host and adds the CA certificate (PEM). Verification stays on; `NODE_EXTRA_CA_CERTS` for the whole kernel is no longer needed. The activation warning says the same. The field still has no effect and is **removed in the release after next**, so a stored value does not trip anything during the update.
- **Request budget declared:** `permissions.network.rate_limit_per_minute: 120` (kernel default without a declaration 60, cap 600). One budget covers every Odoo, OpenRegister and NorthData request, the CRM connection included. Derivation:

  | Share / min | Consumer | Basis |
  |---|---|---|
  | 40 | entity sync | paced client, `ENTITY_SYNC_REQUESTS_PER_MINUTE` (unchanged); a full run is ~60 `search_read` pages (5 000 partners / 100 + five small models) |
  | 30 | `odoo.schema` seeding | one `fields_get` per whitelisted model (23 today, ~30 with the CRM scope) plus `authenticate`, once per activation, cached afterwards |
  | 30 | CRM turns | ~3 concurrent turns x ~10 requests (lead/partner reads, stage/tag lookups, `create` + `message_post`) |
  | 20 | headroom | accounting/HR turns, `enrich_company` (OpenRegister/NorthData keep their own 2 rps limits) |

  A request past the budget still waits and retries (5/10/20/30 s) instead of failing.
- **Each outbound host once:** the literal `api.openregister.de` and `www.northdata.com` entries are gone. The kernel seeds a setup field's default into the install config, so `$config.openregister_base_url` / `$config.northdata_base_url` already resolve to those hosts and `declared.network_hosts` (grants view, TLS trust host picker) listed each twice. An install whose config has no value for these fields at all (not reachable through install or configure) would have `enrich_company` refused; saving the plugin settings once fixes it.
- `ODOO_INSECURE_TLS` is gone from `OdooClientConfig` (`src/kernel-types.ts`); the kernel no longer has that setting, and `OdooClient.fromConfig` no longer reads it.
- `compat.core` stays `>=1.121.0 <2.0`: plugin-api 1.121.0 (kernel v0.276.0) contains the TLS trust grant and the manifest budget (plugin-api 1.119.0).

### Build against the SDK packages from npm (ADR 0405)

- `@idaria/plugin-api` is an exact devDependency from npm (`1.121.0`); the `file:../odoo-bot/...` links and the `tsconfig` `paths` into a core checkout are gone, so the repo builds, tests and packs on its own.
- `compat.core` is now `>=1.121.0 <2.0`: the lower bound equals the plugin-api devDependency, and `npm run package` fails when they drift apart (ADR 0405 §8).
- The `query_graph` tool of the published agent toolkits (`odoo.agentToolkit.{accounting,hr}`) is a local copy of the kernel's `createGraphLookupTool` (`src/graphLookupTool.ts`) instead of an import from `@idaria/verifier`. Name, description, input schema, model whitelists, defaults and answers are unchanged. The kernel export goes away later (byte5ai/idaria#2545).
- `@idaria/verifier` is no longer a peer or dev dependency, `@idaria/orchestrator` no longer a dev dependency: the tests take the turn id for the `EntityRefBus` from a local `AsyncLocalStorage` helper.
- **Rollout:** this release installs only on idaria core v0.276.0 or newer (the first release with plugin-api 1.121.0). Publish to the Hub only after idaria.byte5.net runs v0.276 or newer, with the orchestrator's go.

### Packaging: `npm run package` compiles from a clean `dist/`

- `scripts/build-zip.mjs` now drops this version's old ZIP, empties `dist/`, drops `*.tsbuildinfo` and runs `tsc` itself before staging, and stops on type errors, so the ZIP can no longer miss a module or carry files of deleted sources (byte5ai/idaria-plugin-starter#15). `npm run build` beforehand is no longer needed. `composite` is gone from `tsconfig.json` (no project references). The ZIP from a clean checkout is unchanged. No version or floor change.

## 0.8.0

<!-- rebrand-keep:start -->
### Product rename omadia -> idaria

- The plugin id is now `@idaria/integration-odoo` (was `@omadia/integration-odoo`). Hard cut, no alias for the old id. Consumers that name it (`depends_on`, `requires`, `service_types.from`) must use the new id.
- Dev/peer dependencies moved from `@omadia/{plugin-api,verifier,orchestrator}` to `@idaria/*`; `tsconfig` paths and the test bundle externals follow.
<!-- rebrand-keep:end -->
- Unchanged: services (`odoo.client`, `odoo.cache`, `odoo.schema`, `odoo.enrich`, `odoo.agentToolkit.*`), tools, setup fields, behaviour.

## 0.7.0

### `enrich_company` writes through `ingestEntities` (#13)

- OpenRegister and NorthData results were written through `graph.ingestCompanies`, `ingestPersons`, `ingestCompanyRelations` and `ingestFinancialSnapshots`. The kernel has none of them (gone with the KG-ACL refactor, byte5ai/idaria#120), and the bounded `knowledgeGraph@1` service a plugin gets exposes only the contract methods (ADR 0044). The first `enrich_company` call with a provider switched on failed with `ingestCompanies is not a function`.
- The company and its persons are now `ingestEntities` rows in the provider's own entity system (`src/registryGraph.ts`): `openregister:company:<id>` / `northdata:company:<register key>` and `<system>:person:<synthetic id>`. `permissions.graph.entity_systems` declares `openregister` and `northdata` next to `odoo` (ADR 0167); registry data never lands in `odoo`.
- The contract has no edge write, so managers, shareholders and successors are kept as entity-id references in the company's extras (`managers`, `shareholders`, `successors`).
- Financial snapshots are no longer written: a fact needs a source turn (`FactIngest.sourceTurnId`), which a tool call does not have. The fiscal years stay on the company (`financialYears`) and in the tool's answer.
- A person's birth date is used for the stable id only and is not stored on the node. A person carries no relation list: the graph merges extras per key, so a list written for one company would overwrite another's. The company's relation lists, `riskLevel` and `riskSignals` are always written, empty included, so a later run clears what no longer applies.
- `kernel-types.ts` keeps only kernel shapes: the local `KnowledgeGraph` projection is `ingestEntities` only, and the registry payloads moved to `src/registryTypes.ts`.

### Odoo requests go through `ctx.http`; the private TLS bypass is gone (#10)

- With `ODOO_INSECURE_TLS` / `odoo_insecure_tls` the client sent every Odoo request through its own `undici` agent (`rejectUnauthorized: false`), past the kernel's plugin egress check (S3b, byte5ai/idaria#2152; residual in S3c). Without it, it used the global `fetch`.
- The Odoo client, the connection probe, `OdooClient.fromContext` and the OpenRegister / NorthData clients now send every request through `ctx.http` (`src/odooHttp.ts`): the manifest allow-list (`$config.odoo_url`), the room's host prohibitions and the model-endpoint block apply. A host without `ctx.http` fails activation instead of falling back to a path the kernel cannot see. `OdooClient.fromConfig` (no plugin context) keeps the global `fetch`, which the egress guard checks.
- `ctx.http` allows 60 requests per plugin and minute. A request it refuses with `HttpRateLimitError` waits and is sent again (5 s, 10 s, 20 s, 30 s), so a busy turn slows down instead of failing. The entity sync has its own client, paced at 40 requests per minute, so a run leaves part of the budget to chat tools and the consumer plugins.
- `odoo_insecure_tls` is retired: it has no effect and logs a warning at activation. A private-CA or self-signed Odoo certificate is trusted on the host with `NODE_EXTRA_CA_CERTS` (verification stays on). Disabling verification is LOCAL USE ONLY and never set on a hosted instance. A per-plugin, operator-set trust option for `ctx.http` is proposed in byte5ai/idaria#2381.
- `undici` is no longer a dependency.

## 0.6.1

- Manifest: `permissions.graph.entity_systems: ["odoo"]` (ADR 0167, byte5ai/idaria#2242). The kernel holds this plugin's `knowledgeGraph@1` entity and fact writes to its declared systems; the entity sync writes only `odoo` entities. Without the declaration the kernel logs a `[security-audit]` warning now and refuses the writes once the ADR 0167 transition ends (byte5ai/idaria#2244). Kernels before ADR 0167 strip `odoo` from the list, so the plugin still runs there unchanged.

## 0.6.0

Spec 2042 plugin boundary.

- Manifest: every tool has a `capabilities:` entry with `side_effects: read` (`odoo_version`, `odoo_query`, `odoo_describe`, `odoo_execute` [search/read methods only], `enrich_company` [external registry lookup]). `compat.core` is now `>=1.78.0 <2.0`.
- `permissions.network.outbound` was empty; it now lists the hosts the code reaches: `$config.odoo_url`, `$config.openregister_base_url` + `api.openregister.de`, `$config.northdata_base_url` + `www.northdata.com`.
- Known, not changed: the Odoo, OpenRegister and NorthData clients still use global `fetch` (src/odooClient.ts:131, src/openRegisterClient.ts:76, src/northDataClient.ts:136) and `odoo_insecure_tls` uses an `undici` Agent with its own dispatcher (src/odooClient.ts:1,117-126). Moving them to `ctx.http` is a follow-up once the kernel observes the traffic.

## 0.5.0

Relation pre-fetch for the privacy field classification (byte5ai/idaria#1630
follow-up). Until now the kernel only learned a field's relation once a chat
had read that model, so the `/admin/privacy-fields` suggestions stayed empty
after activation.

- New service `odoo.schema@1` (`OdooSchemaService`, declared under
  `provides:`):
  - `listModels()` returns the read whitelist with each model's scope and the
    tools that read it (`odoo_execute`, plus `odoo_query` when the generic read
    tools are on). It makes no network call.
  - `describeModel(model)` runs one `fields_get` (type, relation, label, help)
    through `executeOdoo`. The whitelist, the response cache and the HR
    red-line stripping apply as they do for the tools, so a red-line field is
    never listed. A model outside the whitelist throws `OdooSchemaError`.
  - It reads the schema only, never a record.
- `odoo_describe` now returns `relation` (the target model) for many2one,
  one2many and many2many fields.

## 0.4.1

Follow-ups to the optional `odoo_db` (0.4.0):

- A login that fails against a *discovered* database now names that
  database and says to set the field if the instance has several. It stays a
  `protocol_auth_failure`: Odoo answers `false` for a wrong key and for a
  user missing from the database alike.
- HTTP 401 on `/web/database/list` (e.g. a proxy blocking `/web/database/*`)
  now reads as "database list unavailable" with status 502. Before, it kept
  status 401 and triggered one useless session retry.
- `OdooClient.fromContext` reads `odoo_db` the same way the setup reader
  does (trimmed, non-string ignored). Before, a non-string value threw on
  `.trim()`.

## 0.4.0

- `odoo_db` is optional. Left empty, the connector uses the first database
  the instance lists at `/web/database/list` (the same JSON-RPC endpoint the
  Odoo database selector uses), so a single-database instance needs only URL,
  login and API key.
  - The name is looked up once per client and logged
    (`[odoo-client] no database configured — using "<db>" …`). A failed
    lookup is not cached, so the next call asks again.
  - A server that does not publish its list (`list_db = False`) or lists no
    database raises an `OdooClientError` that names the setup field to fill
    in. It never counts as a credential rejection: `verifyConnection`
    reports `inconclusive`, and `execute()` does not retry it as an expired
    session.
  - Instances with several databases should keep naming one: the first
    listed entry is not guaranteed to be the one you mean.
  - New `OdooClient.getDb()` returns the database in use. `fromConfig` no
    longer requires `ODOO_DB`.
- Setup form: the field is now "Datenbank-Name (optional)", and its help text
  and the setup guide (en/de) explain the fallback and when to set it.
  Existing installs keep their configured database.

## 0.3.0

- Report rejected Odoo credentials to the operator (idaria#1453). A wrong,
  revoked or expired `odoo_api_key` used to activate cleanly and show
  "Active · configured" until a chat turn failed.
  - New optional export `verifyConnection(ctx)` from the plugin entry. The
    kernel (plugin-api >= 1.35.0) calls it after each activation and from
    `POST /api/v1/admin/runtime/installed/:id/verify`. It runs one fresh
    `common.authenticate`: an accepted uid means `connected`;
    `authenticate → false` means `rejected` with cause
    `protocol_auth_failure`; HTTP 401 means `rejected` with cause `http_401`;
    timeouts, 5xx, DNS failures, unparseable bodies and missing setup fields
    all mean `inconclusive`. It never throws.
  - Call-time reporting: when a real `OdooClient.execute()` call is refused
    (`authenticate → false` or HTTP 401), the plugin reports
    `ctx.status.report({ state: 'error' })`, so the store badge and the tool
    gate react without a chat turn. The next successful authenticated call
    reports `ok`, but only when the plugin raised that error itself. A
    verdict from the kernel's probe is left alone.
  - Neither path sets `title`/`detail`. The plugin cannot see the operator's
    locale, and the web-ui renders its own localized text for a bare `error`.
  - `OdooClientError.authRejection` names the explicit refusal.
    `checkCredentials()` forces a fresh authenticate. Both are documented in
    `INTEGRATION.md`.
- `compat.core` is unchanged (`>=1.0 <2.0`). The new code imports only types
  from `@idaria/plugin-api`, and an older host ignores the `verifyConnection`
  export. A local build now needs plugin-api 1.35.0 types in the sibling
  `odoo-bot` checkout.

## 0.2.2

- Type the setup fields (byte5ai/idaria#1478). `odoo_url`, `openregister_base_url`
  and `northdata_base_url` are `url` (the host rejects non-http(s) values at
  install), the five on/off switches are `boolean` (checkboxes, real YAML
  `false` defaults), sizes/intervals/TTLs are `integer`, and
  `openregister_fetch_level` is an `enum` (minimal / standard / full). The two
  `*_rate_limit_rps` decimals stay `string` because the host has no decimal
  field type.
- Existing installs keep working: the plugin reads both typed values and the
  legacy strings stored before 0.2.2 (`"true"`, `"500000"`). A value it cannot
  read now logs `[odoo] <key>=… is not … — using default …` instead of falling
  back silently.

## 0.2.1

- Declare the provider/consumer capability contract for the odoo retirement
  (idaria#839). Adds `entityRefBus@^1` to `requires:` (kernel-published via the
  knowledge-graph plugins, activate() throws without it) — retiring the
  `@idaria/integration-odoo` row in `STANDALONE_LEGACY_SERVICE_GRANTS_2026_08_20`
  — and declares the plugin-scoped services this integration publishes under
  `provides:` (`odoo.client`, `odoo.cache`, `odoo.agentToolkit.hr`,
  `odoo.agentToolkit.accounting`, `odoo.enrich`) so the odoo sub-agents can
  declare the matching `requires:`.
