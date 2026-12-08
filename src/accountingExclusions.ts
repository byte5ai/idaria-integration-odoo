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
 *  - payroll accounts: the configured account codes, or, when none are
 *    configured, every account named like a payroll account (German and
 *    English charts) — with a setup notice;
 *  - payroll journals: the configured journal codes, or by name likewise;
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
  pinsFor(model: string): Promise<readonly DomainTerm[] | undefined>;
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

/**
 * The setup notice while payroll accounts or journals are recognised by name
 * (no codes configured, or an entry that is not a code), else `undefined`.
 */
export function payrollSetupNotice(settings: PayrollSettings): PluginActionStatus | undefined {
  const invalid = settings.invalid.length > 0;
  if (settings.accounts !== undefined && settings.journals !== undefined && !invalid) return undefined;
  const missing = [
    ...(settings.accounts === undefined ? [PAYROLL_SETUP_KEYS.accounts] : []),
    ...(settings.journals === undefined ? [PAYROLL_SETUP_KEYS.journals] : []),
  ];
  return {
    state: 'needs_action',
    title: 'Lohnkonten festlegen',
    detail: invalid
      ? `Lohnkonten/-journale: ${String(settings.invalid.length)} Eintrag/Einträge sind kein Code, Präfix oder Bereich; bis zur Korrektur werden Lohnkonten und -journale zusätzlich am Namen erkannt.`
      : `Lohnkonten und -journale werden am Namen erkannt und aus der Buchhaltung ausgeblendet. Bitte in den Einstellungen festlegen (${missing.join(', ')}).`,
  };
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
  'lohn', 'löhne', 'loehne', 'gehalt', 'gehälter', 'gehaelter', 'payroll', 'salar', 'wage',
  'sozialversicherung', 'soziale abgaben', 'soziale aufwendungen', 'berufsgenossenschaft',
  'vermögenswirksam', 'altersversorgung', 'social security',
];
/** The same, as a check on the names found (`wage` only as a word: not `Kraftwagen`). */
const ACCOUNT_NAME_RE =
  /lohn|löhne|loehne|gehalt|gehälter|gehaelter|payroll|salar|\bwages?\b|sozialversicherung|soziale (?:abgaben|aufwendungen)|berufsgenossenschaft|vermögenswirksam|altersversorgung|social security/i;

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

/** Whether `err` says the model `hr.employee` does not exist (no HR app). */
function isMissingEmployeeModel(err: unknown): boolean {
  return err instanceof Error && /^\W*hr\.employee\W*$/.test(err.message);
}

interface Structure {
  readonly accounts: readonly number[];
  readonly journals: readonly number[];
  /** Odoo 16 and older: private contacts are partners. */
  readonly privatePartners: boolean;
}

export interface AccountingExclusionsOptions {
  readonly client: Pick<OdooClient, 'execute' | 'version'>;
  readonly settings: PayrollSettings;
  readonly now?: () => number;
}

export class AccountingExclusions implements AccountingFilter {
  private readonly client: Pick<OdooClient, 'execute' | 'version'>;
  private readonly settings: PayrollSettings;
  private readonly now: () => number;
  private structure: { readonly at: number; readonly value: Promise<Structure> } | undefined;
  private readonly inflight = new Map<string, Promise<readonly number[]>>();

  constructor(opts: AccountingExclusionsOptions) {
    this.client = opts.client;
    this.settings = opts.settings;
    this.now = opts.now ?? Date.now;
  }

  /** Whether accounts or journals are recognised by name, for want of a setting. */
  get recognisesByName(): { readonly accounts: boolean; readonly journals: boolean } {
    const invalid = this.settings.invalid.length > 0;
    return {
      accounts: this.settings.accounts === undefined || invalid,
      journals: this.settings.journals === undefined || invalid,
    };
  }

  async pinsFor(model: string): Promise<readonly DomainTerm[] | undefined> {
    if (!EXCLUDING_MODELS.has(model)) return undefined;
    const { accounts, journals } = await this.currentStructure();
    const terms: DomainTerm[] = [];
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
      case 'account.move.line':
        notIn('move_id', await this.payrollMoves());
        notIn('account_id', accounts);
        notIn('journal_id', journals);
        notIn('partner_id', await this.privatePartners());
        break;
      case 'account.payment':
        notIn('move_id', await this.payrollMoves());
        notIn('journal_id', journals);
        notIn('partner_id', await this.privatePartners());
        break;
      case 'account.analytic.line':
        notIn('general_account_id', accounts);
        notIn('partner_id', await this.privatePartners());
        break;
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
    value.catch(() => {
      if (this.structure === entry) this.structure = undefined;
    });
    return value;
  }

  private async loadStructure(): Promise<Structure> {
    const byName = this.recognisesByName;
    const [accounts, journals, major] = await Promise.all([
      this.payrollAccounts(byName.accounts),
      this.payrollJournals(byName.journals),
      this.client.version().then(odooMajorVersion),
    ]);
    // An unknown version is treated as an old one: more is left out, not less.
    return { accounts, journals, privatePartners: major === undefined || major <= 16 };
  }

  private async search(model: string, domain: unknown[], fields: string[]): Promise<Array<Record<string, unknown>>> {
    return rowsOf(
      await this.client.execute({ model, method: 'search_read', positionalArgs: [domain], kwargs: { fields, ...ALL_RECORDS } }),
    );
  }

  private async payrollAccounts(byName: boolean): Promise<readonly number[]> {
    const ids = new Set<number>();
    const patterns = this.settings.accounts;
    if (patterns !== undefined) {
      for (const row of await this.search('account.account', [], ['code'])) {
        const code = typeof row['code'] === 'string' ? row['code'] : '';
        if (patterns.some((p) => matchesCode(code, p))) ids.add(Number(row['id']));
      }
    }
    if (byName) {
      const domain = anyOf(ACCOUNT_NAME_PARTS.map((part): DomainTerm => ['name', 'ilike', part]));
      for (const row of await this.search('account.account', domain, ['name'])) {
        if (typeof row['name'] === 'string' && ACCOUNT_NAME_RE.test(row['name'])) ids.add(Number(row['id']));
      }
    }
    return [...ids].sort((a, b) => a - b);
  }

  private async payrollJournals(byName: boolean): Promise<readonly number[]> {
    const ids = new Set<number>();
    const codes = this.settings.journals;
    if (codes !== undefined) {
      for (const row of await this.search('account.journal', [], ['code'])) {
        if (typeof row['code'] === 'string' && codes.includes(row['code'].toUpperCase())) ids.add(Number(row['id']));
      }
    }
    if (byName) {
      const domain = anyOf(JOURNAL_NAME_PARTS.map((part): DomainTerm => ['name', 'ilike', part]));
      for (const row of await this.search('account.journal', domain, ['name'])) {
        if (typeof row['name'] === 'string' && JOURNAL_NAME_RE.test(row['name'])) ids.add(Number(row['id']));
      }
    }
    return [...ids].sort((a, b) => a - b);
  }

  /** Concurrent reads share one lookup; each new read starts a fresh one. */
  private shared(key: string, load: () => Promise<readonly number[]>): Promise<readonly number[]> {
    const running = this.inflight.get(key);
    if (running) return running;
    const value = load().finally(() => this.inflight.delete(key));
    this.inflight.set(key, value);
    return value;
  }

  /** Journal entries in a payroll journal or with a line on a payroll account. */
  private payrollMoves(): Promise<readonly number[]> {
    return this.shared('moves', async () => {
      const { accounts, journals } = await this.currentStructure();
      const terms: DomainTerm[] = [];
      if (journals.length > 0) terms.push(['journal_id', 'in', [...journals]]);
      if (accounts.length > 0) terms.push(['line_ids.account_id', 'in', [...accounts]]);
      if (terms.length === 0) return [];
      return idsOf(
        await this.client.execute({ model: 'account.move', method: 'search', positionalArgs: [anyOf(terms)], kwargs: {} }),
      );
    });
  }

  /** Odoo 16 and older: private contacts, and employee home addresses that serve as nothing else. */
  private privatePartners(): Promise<readonly number[]> {
    return this.shared('partners', async () => {
      if (!(await this.currentStructure()).privatePartners) return [];
      const ids = new Set(idsOf(await this.client.execute({
        model: 'res.partner',
        method: 'search',
        positionalArgs: [[['type', '=', 'private']]],
        kwargs: { ...ALL_RECORDS },
      })));
      let homes: number[] = [];
      try {
        homes = (await this.search('hr.employee', [['address_home_id', '!=', false]], ['address_home_id']))
          .map((row) => row['address_home_id'])
          .filter((value): value is [number, string] => Array.isArray(value) && typeof value[0] === 'number')
          .map((value) => value[0]);
      } catch (err) {
        if (!isMissingEmployeeModel(err)) throw err;
      }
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
