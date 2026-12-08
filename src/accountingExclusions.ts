/**
 * Payroll accounts, payroll journals and private employee contacts are not
 * part of the accounting scope. HR reads them through `@idaria/agent-odoo-hr`
 * behind its access scope (`hr.records`, ADR 0424); the generic read tools,
 * the accounting toolkit and the restricted `odoo.client` facade do not.
 *
 * Every read in the accounting scope of a model listed in
 * {@link EXCLUDING_MODELS} gets conditions in front of its domain (`ids` of a
 * `read` are narrowed the same way), so search results, counts and
 * `read_group` sums leave out:
 *
 *  - payroll accounts: the configured account codes, and always every account
 *    named like a payroll account (German and English charts); a setup notice
 *    while no codes are configured or the configured ones match nothing;
 *  - payroll journals: the configured journal codes and by name likewise;
 *  - every journal entry in a payroll journal or with a line on a payroll
 *    account, and its lines and payments;
 *  - private employee contacts (Odoo 16 and older): partners of type
 *    `private`, and the home address partners of employees that serve as
 *    nothing else (no user, no company). From Odoo 17 on the private address
 *    lives on the employee, an HR model; work contacts stay readable.
 *
 * Accounts and journals are resolved at most every {@link STRUCTURE_TTL_MS};
 * journal entries and private contacts on every read, so a new payroll entry
 * is left out from its first read. Anything that cannot be resolved refuses
 * the read (fail closed).
 */

import type { PluginActionStatus } from '@idaria/plugin-api';

import type { OdooClient, OdooServerVersion } from './odooClient.js';

export const PAYROLL_SETUP_KEYS = {
  accounts: 'odoo_payroll_accounts',
  journals: 'odoo_payroll_journals',
} as const;

/** One condition of an Odoo domain. */
export type DomainTerm = readonly [field: string, operator: string, value: unknown];

/** A condition or the `|` that joins the next two (prefix notation). */
export type PinTerm = DomainTerm | '|';

/** The models whose reads in the accounting scope get the conditions. */
export const EXCLUDING_MODELS: ReadonlySet<string> = new Set([
  'account.account',
  'account.journal',
  'account.move',
  'account.move.line',
  'account.payment',
  'account.analytic.line',
  'res.partner',
]);

export const STRUCTURE_TTL_MS = 5 * 60 * 1000;

/** The tool answer when the accounting scope could not tell which records it covers. */
export const FILTER_UNAVAILABLE_TEXT = (model: string): string =>
  `Error: accounting_filter_unavailable — ${model}: the accounting scope could not determine which records it covers, so nothing was read. Try again later.`;

/** What the accounting scope asks of the exclusions. */
export interface AccountingFilter {
  /** The conditions for a read of `model`; `undefined` for a model without
   *  any. Rejects when they cannot be resolved. */
  pinsFor(model: string): Promise<readonly PinTerm[] | undefined>;
}

type CodePattern =
  | { readonly kind: 'exact'; readonly code: string }
  | { readonly kind: 'prefix'; readonly prefix: string }
  | { readonly kind: 'range'; readonly from: string; readonly to: string };

export interface PayrollSettings {
  /** Configured account codes; `undefined` when none are configured. */
  readonly accounts?: readonly CodePattern[];
  /** Configured journal codes (upper case); `undefined` when none are configured. */
  readonly journals?: readonly string[];
  /** Entries that are not a code, prefix or range. Name matching then applies as well. */
  readonly invalid: readonly string[];
}

const CODE = '[A-Za-z0-9.]+';
const EXACT_RE = new RegExp(`^(${CODE})$`);
const PREFIX_RE = new RegExp(`^(${CODE})\\*$`);
const RANGE_RE = new RegExp(`^(${CODE})\\s*-\\s*(${CODE})$`);
const JOURNAL_CODE_RE = /^[A-Za-z0-9_-]{1,16}$/;

function entries(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  return raw
    .split(/[,;\n]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

function accountPattern(entry: string): CodePattern | undefined {
  const exact = EXACT_RE.exec(entry);
  if (exact) return { kind: 'exact', code: exact[1] ?? entry };
  const prefix = PREFIX_RE.exec(entry);
  if (prefix) return { kind: 'prefix', prefix: prefix[1] ?? '' };
  const range = RANGE_RE.exec(entry);
  if (range) {
    const from = range[1] ?? '';
    const to = range[2] ?? '';
    if (from.length === to.length && from <= to) return { kind: 'range', from, to };
  }
  return undefined;
}

/**
 * Reads the setup fields: account codes (`4100`), prefixes (`41*`) and
 * ranges of equal length (`4100-4199`, matching `4120` and `41200`), and
 * journal codes, each separated by comma, semicolon or line break.
 */
export function parsePayrollSettings(raw: { readonly accounts: unknown; readonly journals: unknown }): PayrollSettings {
  const invalid: string[] = [];
  const accounts: CodePattern[] = [];
  for (const entry of entries(raw.accounts)) {
    const pattern = accountPattern(entry);
    if (pattern) accounts.push(pattern);
    else invalid.push(entry);
  }
  const journals: string[] = [];
  for (const entry of entries(raw.journals)) {
    if (JOURNAL_CODE_RE.test(entry)) journals.push(entry.toUpperCase());
    else invalid.push(entry);
  }
  return {
    ...(accounts.length > 0 ? { accounts } : {}),
    ...(journals.length > 0 ? { journals } : {}),
    invalid,
  };
}

/** The setup notice while the technical user cannot read employees' work contacts. */
export const HR_RIGHTS_NOTICE: PluginActionStatus = {
  state: 'needs_action',
  title: 'Leserechte fehlen',
  detail:
    'Der Technical-User der Odoo-Verbindung kann die Mitarbeiter bzw. ihre Arbeitskontakte nicht lesen oder nicht feststellen, ob die HR-App installiert ist; Buchhaltungsabfragen werden abgelehnt. Gib ihm Leserechte auf Mitarbeiter (HR-Sachbearbeitung) oder Lesezugriff auf Modelle.',
};

/** Configured payroll codes that match no account or journal in Odoo. */
export interface UnmatchedPayrollCodes {
  readonly accounts: boolean;
  readonly journals: boolean;
}

/**
 * The setup notice, else `undefined`: while no codes are configured, while an
 * entry is not a code, and while configured codes match nothing in Odoo.
 * Payroll accounts and journals are recognised by name in every case.
 */
export function payrollSetupNotice(
  settings: PayrollSettings,
  unmatched: UnmatchedPayrollCodes = { accounts: false, journals: false },
): PluginActionStatus | undefined {
  const notice = (detail: string): PluginActionStatus => ({ state: 'needs_action', title: 'Lohnkonten festlegen', detail });
  if (unmatched.accounts || unmatched.journals) {
    const keys = [
      ...(unmatched.accounts ? [PAYROLL_SETUP_KEYS.accounts] : []),
      ...(unmatched.journals ? [PAYROLL_SETUP_KEYS.journals] : []),
    ];
    return notice(`Die eingetragenen Codes (${keys.join(', ')}) treffen kein Konto bzw. Journal in Odoo; Lohnkonten und -journale werden bis zur Korrektur nur am Namen erkannt.`);
  }
  if (settings.invalid.length > 0) {
    return notice(`Lohnkonten/-journale: ${String(settings.invalid.length)} Eintrag/Einträge sind kein Code, Präfix oder Bereich.`);
  }
  const missing = [
    ...(settings.accounts === undefined ? [PAYROLL_SETUP_KEYS.accounts] : []),
    ...(settings.journals === undefined ? [PAYROLL_SETUP_KEYS.journals] : []),
  ];
  if (missing.length === 0) return undefined;
  return notice(`Lohnkonten und -journale werden am Namen erkannt und aus der Buchhaltung ausgeblendet. Bitte in den Einstellungen festlegen (${missing.join(', ')}).`);
}

function matchesCode(code: string, pattern: CodePattern): boolean {
  switch (pattern.kind) {
    case 'exact':
      return code === pattern.code;
    case 'prefix':
      return code.startsWith(pattern.prefix);
    case 'range': {
      const head = code.slice(0, pattern.from.length);
      return head.length === pattern.from.length && head >= pattern.from && head <= pattern.to;
    }
  }
}

/** Name parts of payroll accounts (German and English charts); searched with `ilike`. */
const ACCOUNT_NAME_PARTS = [
  'lohn', 'löhne', 'loehne', 'gehalt', 'gehälter', 'gehaelter', 'tantieme', 'mitunternehmer', 'aushilfe',
  'krankengeld', 'versorgungskasse', 'unterstützung', 'unterstuetzung', 'sozialversicherung', 'soziale',
  'sozialen sicherheit', 'berufsgenossenschaft', 'vermögenswirksam', 'vermögensbildung', 'altersversorgung',
  'payroll', 'salar', 'wage', 'social security', 'pension',
];
/**
 * The same, as a check on the names found: `wage` only as a word (not
 * `Kraftwagen`), `lohn` not as contract work (`Lohnfertigung`, `Lohnarbeiten`).
 */
const ACCOUNT_NAME_RE =
  /lohn(?!fertigung|arbeit|bearbeitung|veredel)|löhne|loehne|gehalt|gehälter|gehaelter|tantieme|mitunternehmer|aushilfe|krankengeld|versorgungskasse|unterst(?:ü|ue)tzung|sozialversicherung|soziale (?:abgaben|aufwendungen)|sozialen sicherheit|berufsgenossenschaft|vermögenswirksam|vermögensbildung|altersversorgung|payroll|salar|\bwages?\b|social security|pension/i;

const JOURNAL_NAME_PARTS = ['lohn', 'gehalt', 'payroll', 'salar', 'paie'];
const JOURNAL_NAME_RE = /lohn|gehalt|payroll|salar|\bpaie\b/i;

const ALL_RECORDS = { context: { active_test: false } } as const;

function anyOf(terms: readonly DomainTerm[]): unknown[] {
  return [...terms.slice(1).map(() => '|'), ...terms.map((t) => [...t])];
}

function idsOf(value: unknown): number[] {
  if (!Array.isArray(value)) throw new Error('unexpected Odoo answer');
  return value.map((row) => {
    const id = typeof row === 'number' ? row : (row as { id?: unknown } | null)?.id;
    if (typeof id !== 'number') throw new Error('unexpected Odoo answer');
    return id;
  });
}

function rowsOf(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) throw new Error('unexpected Odoo answer');
  return value as Array<Record<string, unknown>>;
}

/** The major version of the Odoo server, `undefined` when it cannot be read. */
export function odooMajorVersion(version: OdooServerVersion): number | undefined {
  const first = version.server_version_info?.[0];
  if (typeof first === 'number' && Number.isInteger(first)) return first;
  const match = /(\d+)/.exec(version.server_version ?? '');
  return match ? Number(match[1]) : undefined;
}

/** What a failed lookup is logged as: its kind and status, at most 200 characters of its message. */
function describeFailure(err: unknown): string {
  if (!(err instanceof Error)) return typeof err;
  const status = (err as { status?: unknown }).status;
  return `${err.name}${typeof status === 'number' ? ` ${String(status)}` : ''}: ${err.message.slice(0, 200)}`;
}

interface Structure {
  readonly accounts: readonly number[];
  readonly journals: readonly number[];
  /** Odoo 16 and older: private contacts are partners. */
  readonly privatePartners: boolean;
  /** Whether the HR app is installed (`hr.employee` exists). */
  readonly employees: boolean;
  /** Whether an employee names its work contact (`work_contact_id`, Odoo 17+). */
  readonly workContactField: boolean;
  /** Bank and cash journals: where payments to and from employees are booked. */
  readonly moneyJournals: readonly number[];
  /** The analytic line's field for its journal item, from the schema. */
  readonly analyticItemField: string | undefined;
  /** Whether analytic lines name an employee (timesheets installed). */
  readonly analyticEmployee: boolean;
}

export interface AccountingExclusionsOptions {
  readonly client: Pick<OdooClient, 'execute' | 'version'>;
  readonly settings: PayrollSettings;
  readonly now?: () => number;
  /** Server log for failed lookups; never record data. */
  readonly log?: (message: string) => void;
  /** Called after each lookup of accounts and journals with configured codes that matched nothing. */
  readonly onUnmatched?: (unmatched: UnmatchedPayrollCodes) => void;
  /** Called after each lookup of the structure: whether the technical user lacks HR read rights. */
  readonly onHrRights?: (missing: boolean) => void;
}

export class AccountingExclusions implements AccountingFilter {
  private readonly client: Pick<OdooClient, 'execute' | 'version'>;
  private readonly settings: PayrollSettings;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly onUnmatched: ((unmatched: UnmatchedPayrollCodes) => void) | undefined;
  private readonly onHrRights: ((missing: boolean) => void) | undefined;
  private structure: { readonly at: number; readonly value: Promise<Structure> } | undefined;
  private readonly inflight = new Map<string, Promise<readonly number[]>>();

  constructor(opts: AccountingExclusionsOptions) {
    this.client = opts.client;
    this.settings = opts.settings;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => undefined);
    this.onUnmatched = opts.onUnmatched;
    this.onHrRights = opts.onHrRights;
  }

  async pinsFor(model: string): Promise<readonly PinTerm[] | undefined> {
    if (!EXCLUDING_MODELS.has(model)) return undefined;
    const { accounts, journals, analyticItemField, analyticEmployee } = await this.currentStructure();
    const terms: PinTerm[] = [];
    const notIn = (field: string, ids: readonly number[]): void => {
      if (ids.length > 0) terms.push([field, 'not in', [...ids]]);
    };
    switch (model) {
      case 'account.account':
        notIn('id', accounts);
        break;
      case 'account.journal':
        notIn('id', journals);
        break;
      case 'res.partner':
        notIn('id', await this.privatePartners());
        break;
      case 'account.move':
        notIn('id', await this.payrollMoves());
        notIn('journal_id', journals);
        notIn('partner_id', await this.privatePartners());
        break;
      case 'account.move.line': {
        notIn('move_id', await this.payrollMoves());
        notIn('account_id', accounts);
        notIn('journal_id', journals);
        const privates = await this.privatePartners();
        notIn('partner_id', privates);
        // The entry's partner too: an item of an entry with a private contact
        // is left out even when the item names another partner or none.
        notIn('move_id.partner_id', privates);
        break;
      }
      case 'account.payment':
        notIn('move_id', await this.payrollMoves());
        notIn('journal_id', journals);
        notIn('partner_id', await this.privatePartners());
        break;
      case 'account.analytic.line': {
        // Timesheet lines name an employee and carry their cost: HR data,
        // read through the HR plugin only.
        if (analyticEmployee) terms.push(['employee_id', '=', false]);
        notIn('general_account_id', accounts);
        notIn('partner_id', await this.privatePartners());
        // An analytic line of a journal item in a payroll entry, whatever its
        // account. The field is read from the schema (`move_id` on Odoo 15).
        const moves = await this.payrollMoves();
        if (moves.length > 0) {
          if (analyticItemField === undefined) throw new Error('the journal item field of analytic lines is unknown');
          terms.push('|', [analyticItemField, '=', false], [`${analyticItemField}.move_id`, 'not in', [...moves]]);
        }
        break;
      }
    }
    return terms;
  }

  /** The ids the entity sync leaves out of the knowledge graph. */
  async excludedIds(model: 'res.partner' | 'account.account' | 'account.journal'): Promise<readonly number[]> {
    if (model === 'res.partner') return this.privatePartners();
    const structure = await this.currentStructure();
    return model === 'account.account' ? structure.accounts : structure.journals;
  }

  private currentStructure(): Promise<Structure> {
    const cached = this.structure;
    if (cached && this.now() - cached.at < STRUCTURE_TTL_MS) return cached.value;
    const value = this.loadStructure();
    const entry = { at: this.now(), value };
    this.structure = entry;
    // A failed load is not kept: the next read tries again.
    value.catch((err: unknown) => {
      this.log(`[odoo] accounting filter: lookup of payroll accounts and journals failed (${describeFailure(err)})`);
      if (this.structure === entry) this.structure = undefined;
    });
    return value;
  }

  private async loadStructure(): Promise<Structure> {
    const [accounts, journals, major, analytic] = await Promise.all([
      this.payrollAccounts(),
      this.payrollJournals(),
      this.client.version().then(odooMajorVersion),
      this.analyticSchema(),
    ]);
    this.onUnmatched?.({ accounts: accounts.unmatched, journals: journals.unmatched });
    // An unknown version is treated as an old one: more is left out, not less.
    const privatePartners = major === undefined || major <= 16;
    const employeeFields = await this.employeeSchema();
    const employees = employeeFields !== undefined;
    const workContactField = this.workContactField(employeeFields, major);
    this.onHrRights?.(false);
    return {
      accounts: accounts.ids,
      journals: journals.ids,
      privatePartners,
      employees,
      workContactField,
      moneyJournals: idsOf(await this.client.execute({
        model: 'account.journal',
        method: 'search',
        positionalArgs: [[['type', 'in', ['bank', 'cash']]]],
        kwargs: { ...ALL_RECORDS },
      })),
      analyticItemField: analytic.itemField,
      analyticEmployee: analytic.employee,
    };
  }

  /**
   * From the analytic line's schema: its many2one to the journal item
   * (`move_line_id` on Odoo 16+, `move_id` on 15) and whether it names an
   * employee (`employee_id`, timesheets).
   */
  private async analyticSchema(): Promise<{ readonly itemField: string | undefined; readonly employee: boolean }> {
    const fields = await this.client.execute({
      model: 'account.analytic.line',
      method: 'fields_get',
      positionalArgs: [],
      kwargs: { attributes: ['type', 'relation'] },
    });
    if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) throw new Error('unexpected Odoo answer');
    const relationOf = (name: string): unknown => ((fields as Record<string, unknown>)[name] as { relation?: unknown } | undefined)?.relation;
    const itemField = ['move_line_id', 'move_id'].find((name) => relationOf(name) === 'account.move.line');
    return { itemField, employee: relationOf('employee_id') === 'hr.employee' };
  }

  /**
   * Whether employees name their work contact. From Odoo 17 on every
   * employee has one, a user or not, and payments to employees are booked on
   * it: when the schema does not show the field (a technical user without HR
   * read rights sees the public employee), those payments could not be
   * recognised, so the filter refuses (an unknown version counts as 17+).
   */
  private workContactField(employeeFields: Record<string, unknown> | undefined, major: number | undefined): boolean {
    if (employeeFields === undefined) return false;
    const present = (employeeFields['work_contact_id'] as { relation?: unknown } | undefined)?.relation === 'res.partner';
    if (!present && (major === undefined || major >= 17)) {
      this.onHrRights?.(true);
      throw new Error("employees' work contacts are not readable (the technical user needs HR read rights)");
    }
    return present;
  }

  /**
   * The schema of `hr.employee` when the HR app is installed, `undefined`
   * when it is not. `fields_get` answers for any user; when it fails (no such
   * model, or no access), `ir.model` decides. When both fail, whether
   * employees exist cannot be told, so the filter refuses.
   */
  private async employeeSchema(): Promise<Record<string, unknown> | undefined> {
    try {
      const fields = await this.client.execute({
        model: 'hr.employee',
        method: 'fields_get',
        positionalArgs: [],
        kwargs: { attributes: ['type', 'relation'] },
      });
      if (typeof fields === 'object' && fields !== null && !Array.isArray(fields) && Object.keys(fields).length > 0) {
        return fields as Record<string, unknown>;
      }
    } catch {
      // Cross-checked below.
    }
    let installed: boolean;
    try {
      installed = await this.modelExists('hr.employee');
    } catch (err) {
      this.onHrRights?.(true);
      throw new Error(`whether the HR app is installed cannot be read (the technical user needs read access to models or HR read rights): ${err instanceof Error ? err.message.slice(0, 120) : 'error'}`);
    }
    if (installed) {
      this.onHrRights?.(true);
      throw new Error("employees exist but their schema is not readable (the technical user needs HR read rights)");
    }
    return undefined;
  }

  /** Whether `model` is installed, from `ir.model`: no guessing from an error text. */
  private async modelExists(model: string): Promise<boolean> {
    const count = await this.client.execute({
      model: 'ir.model',
      method: 'search_count',
      positionalArgs: [[['model', '=', model]]],
      kwargs: {},
    });
    if (typeof count !== 'number') throw new Error('unexpected Odoo answer');
    return count > 0;
  }

  private async search(model: string, domain: unknown[], fields: string[]): Promise<Array<Record<string, unknown>>> {
    return rowsOf(
      await this.client.execute({ model, method: 'search_read', positionalArgs: [domain], kwargs: { fields, ...ALL_RECORDS } }),
    );
  }

  /** Configured codes and, always, names. `unmatched`: codes configured, none found. */
  private async payrollAccounts(): Promise<{ readonly ids: readonly number[]; readonly unmatched: boolean }> {
    const ids = new Set<number>();
    const patterns = this.settings.accounts;
    let unmatched = false;
    if (patterns !== undefined) {
      for (const row of await this.search('account.account', [], ['code'])) {
        const code = typeof row['code'] === 'string' ? row['code'] : '';
        if (patterns.some((p) => matchesCode(code, p))) ids.add(Number(row['id']));
      }
      unmatched = ids.size === 0;
    }
    {
      const domain = anyOf(ACCOUNT_NAME_PARTS.map((part): DomainTerm => ['name', 'ilike', part]));
      for (const row of await this.search('account.account', domain, ['name'])) {
        if (typeof row['name'] === 'string' && ACCOUNT_NAME_RE.test(row['name'])) ids.add(Number(row['id']));
      }
    }
    return { ids: [...ids].sort((a, b) => a - b), unmatched };
  }

  private async payrollJournals(): Promise<{ readonly ids: readonly number[]; readonly unmatched: boolean }> {
    const ids = new Set<number>();
    const codes = this.settings.journals;
    let unmatched = false;
    if (codes !== undefined) {
      for (const row of await this.search('account.journal', [], ['code'])) {
        if (typeof row['code'] === 'string' && codes.includes(row['code'].toUpperCase())) ids.add(Number(row['id']));
      }
      unmatched = ids.size === 0;
    }
    {
      const domain = anyOf(JOURNAL_NAME_PARTS.map((part): DomainTerm => ['name', 'ilike', part]));
      for (const row of await this.search('account.journal', domain, ['name'])) {
        if (typeof row['name'] === 'string' && JOURNAL_NAME_RE.test(row['name'])) ids.add(Number(row['id']));
      }
    }
    return { ids: [...ids].sort((a, b) => a - b), unmatched };
  }

  /** Concurrent reads share one lookup; each new read starts a fresh one. */
  private shared(key: string, load: () => Promise<readonly number[]>): Promise<readonly number[]> {
    const running = this.inflight.get(key);
    if (running) return running;
    const value = load()
      .catch((err: unknown) => {
        this.log(`[odoo] accounting filter: lookup of ${key} failed (${describeFailure(err)})`);
        throw err;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, value);
    return value;
  }

  /** Journal entries in a payroll journal or with a line on a payroll account. */
  private payrollMoves(): Promise<readonly number[]> {
    return this.shared('moves', async () => {
      const structure = await this.currentStructure();
      const { accounts, journals, moneyJournals } = structure;
      // Each entry is one domain expression; they are joined by `|`.
      const expressions: unknown[][] = [];
      if (journals.length > 0) expressions.push([['journal_id', 'in', [...journals]]]);
      if (accounts.length > 0) expressions.push([['line_ids.account_id', 'in', [...accounts]]]);
      // Payments to and from employees (net pay, reimbursements): entries in
      // a bank or cash journal that name an employee's work contact.
      const contacts = await this.employeeContacts(structure);
      if (contacts.length > 0 && moneyJournals.length > 0) {
        expressions.push([
          '&',
          ['journal_id', 'in', [...moneyJournals]],
          '|',
          ['partner_id', 'in', [...contacts]],
          ['line_ids.partner_id', 'in', [...contacts]],
        ]);
      }
      if (expressions.length === 0) return [];
      const domain = [...expressions.slice(1).map(() => '|'), ...expressions.flat()];
      return idsOf(await this.client.execute({ model: 'account.move', method: 'search', positionalArgs: [domain], kwargs: {} }));
    });
  }

  /**
   * The partners that stand for employees: their work contacts (Odoo 17+)
   * and the partners of their users. Archived employees count as well.
   */
  private async employeeContacts(structure: Structure): Promise<readonly number[]> {
    if (!structure.employees) return [];
    // Through the employees themselves (`user_id`, `work_contact_id`), which
    // Odoo also answers for a user without HR rights (from the public
    // employee), then the users' partners: no search across employee records.
    const fields = ['user_id', ...(structure.workContactField ? ['work_contact_id'] : [])];
    const ids = new Set<number>();
    const users = new Set<number>();
    const firstId = (value: unknown): number | undefined =>
      Array.isArray(value) && typeof value[0] === 'number' ? value[0] : undefined;
    for (const row of await this.search('hr.employee', [], fields)) {
      const contact = firstId(row['work_contact_id']);
      if (contact !== undefined) ids.add(contact);
      const user = firstId(row['user_id']);
      if (user !== undefined) users.add(user);
    }
    if (users.size > 0) {
      const rows = rowsOf(
        await this.client.execute({ model: 'res.users', method: 'read', positionalArgs: [[...users], ['partner_id']], kwargs: {} }),
      );
      for (const row of rows) {
        const partner = firstId(row['partner_id']);
        if (partner !== undefined) ids.add(partner);
      }
    }
    return [...ids].sort((a, b) => a - b);
  }

  /** Odoo 16 and older: private contacts, and employee home addresses that serve as nothing else. */
  private privatePartners(): Promise<readonly number[]> {
    return this.shared('partners', async () => {
      const structure = await this.currentStructure();
      if (!structure.privatePartners) return [];
      const ids = new Set(idsOf(await this.client.execute({
        model: 'res.partner',
        method: 'search',
        positionalArgs: [[['type', '=', 'private']]],
        kwargs: { ...ALL_RECORDS },
      })));
      // Without the HR app there are no employees, so no home addresses.
      const homes = structure.employees
        ? (await this.search('hr.employee', [['address_home_id', '!=', false]], ['address_home_id']))
            .map((row) => row['address_home_id'])
            .filter((value): value is [number, string] => Array.isArray(value) && typeof value[0] === 'number')
            .map((value) => value[0])
        : [];
      if (homes.length > 0) {
        const only = await this.client.execute({
          model: 'res.partner',
          method: 'search',
          positionalArgs: [[['id', 'in', homes], ['user_ids', '=', false], ['is_company', '=', false]]],
          kwargs: { ...ALL_RECORDS },
        });
        for (const id of idsOf(only)) ids.add(id);
      }
      return [...ids].sort((a, b) => a - b);
    });
  }
}
