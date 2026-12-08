/**
 * Payroll accounts, payroll journals and private employee contacts are not
 * part of the accounting scope: every accounting read of the models the
 * filter narrows gets its conditions in front of the domain, `read` ids are
 * narrowed, and the read is refused when the filter cannot be resolved.
 */
import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { EntityRefBus } from '@idaria/plugin-api';
import {
  AccountingExclusions,
  OdooEntitySync,
  createAuthStatusReporter,
  executeOdoo,
  odooMajorVersion,
  parsePayrollSettings,
  payrollSetupNotice,
  STRUCTURE_TTL_MS,
  type AccountingFilter,
  type OdooClient,
} from '@idaria/integration-odoo';
import { turnContext } from './support/turnContext.js';
import { schemaAnswer } from './support/schema.js';

interface Sent {
  model: string;
  method: string;
  positionalArgs: unknown[];
  kwargs: Record<string, unknown>;
}

const newBus = (): EntityRefBus => new EntityRefBus({ getCurrentTurnId: () => turnContext.currentTurnId() });

/** A fake Odoo: `answer` per request, every request recorded. */
function fakeOdoo(answer: (req: Sent) => unknown, serverVersion = '17.0'): { client: OdooClient; sent: Sent[] } {
  const sent: Sent[] = [];
  const client = {
    execute: async (req: Sent) => {
      sent.push(req);
      return schemaAnswer(req.method, answer(req));
    },
    version: async () => ({ server_version: serverVersion }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any as OdooClient;
  return { client, sent };
}

const CHART = [
  { id: 1, code: '4120', name: 'Gehälter' },
  { id: 2, code: '8400', name: 'Erlöse 19 % USt' },
  { id: 3, code: '41200', name: 'Gehälter Aushilfen' },
  { id: 4, code: '1740', name: 'Verbindlichkeiten aus Lohn und Gehalt' },
  { id: 5, code: '4530', name: 'Laufende Kraftwagenkosten' },
  { id: 6, code: '1200', name: 'Bank' },
  { id: 7, code: '3100', name: 'Fremdleistungen Lohnfertigung' },
];
const JOURNALS = [
  { id: 10, code: 'BNK1', name: 'Bank' },
  { id: 11, code: 'LOHN', name: 'Lohnbuchhaltung' },
  { id: 12, code: 'MISC', name: 'Sonstige' },
];

/** What the fake Odoo answers for the filter's own lookups. */
function odooAnswers(opts: {
  moves?: number[];
  privates?: number[];
  homes?: unknown;
  homeOnly?: number[];
  hrInstalled?: number | Error;
  analyticItem?: string;
  timesheets?: boolean;
  moneyJournals?: number[];
  workContacts?: number[];
  userPartners?: number[];
  /** The technical user sees no `work_contact_id` (no HR read rights). */
  noWorkContactField?: boolean;
  /** `fields_get` on `hr.employee` fails (no such model, or no access). */
  employeeSchemaFails?: boolean;
} = {}) {
  return (req: Sent): unknown => {
    const domain = JSON.stringify(req.positionalArgs[0] ?? []);
    if (req.model === 'account.journal' && req.method === 'search') return opts.moneyJournals ?? [];
    if (req.model === 'hr.employee' && req.method === 'fields_get') {
      // As Odoo: a model that is not installed has no schema.
      if (opts.employeeSchemaFails === true || opts.hrInstalled === 0) throw new Error("Odoo JSON-RPC error: Object hr.employee doesn't exist");
      return opts.noWorkContactField ? { name: { type: 'char' } } : { name: { type: 'char' }, work_contact_id: { type: 'many2one', relation: 'res.partner' } };
    }
    const fields = (req.kwargs['fields'] as string[] | undefined) ?? [];
    if (req.model === 'hr.employee' && fields.includes('user_id')) {
      return [
        ...(opts.workContacts ?? []).map((id, i) => ({ id: i + 1, user_id: false, ...(fields.includes('work_contact_id') ? { work_contact_id: [id, 'Erika Musterfrau'] } : {}) })),
        ...(opts.userPartners ?? []).map((_, i) => ({ id: 50 + i, user_id: [900 + i, 'erika'], ...(fields.includes('work_contact_id') ? { work_contact_id: false } : {}) })),
      ];
    }
    if (req.model === 'res.users' && req.method === 'read') {
      return (req.positionalArgs[0] as number[]).map((id) => ({ id, partner_id: [(opts.userPartners ?? [])[id - 900], 'Erika Musterfrau'] }));
    }
    if (req.model === 'account.analytic.line' && req.method === 'fields_get') {
      return {
        [opts.analyticItem ?? 'move_line_id']: { type: 'many2one', relation: 'account.move.line' },
        ...(opts.timesheets === true ? { employee_id: { type: 'many2one', relation: 'hr.employee' } } : {}),
      };
    }
    if (req.model === 'ir.model') {
      if (opts.hrInstalled instanceof Error) throw opts.hrInstalled;
      return opts.hrInstalled ?? 1;
    }
    if (req.model === 'account.account' && req.method === 'search_read') {
      // As Odoo's ilike would: every name containing a part, contract work included.
      return domain.includes('ilike') ? CHART.filter((a) => /lohn|gehalt|gehälter|wage/i.test(a.name)) : CHART;
    }
    if (req.model === 'account.journal' && req.method === 'search_read') {
      return domain.includes('ilike') ? JOURNALS.filter((j) => /lohn/i.test(j.name)) : JOURNALS;
    }
    if (req.model === 'account.move' && req.method === 'search') return opts.moves ?? [100, 101];
    if (req.model === 'res.partner' && req.method === 'search') {
      return domain.includes('private') ? (opts.privates ?? [50]) : (opts.homeOnly ?? [51]);
    }
    if (req.model === 'hr.employee') {
      if (opts.homes instanceof Error) throw opts.homes;
      return opts.homes ?? [{ id: 7, address_home_id: [51, 'Erika Musterfrau'] }, { id: 8, address_home_id: [52, 'Max Beispiel'] }];
    }
    return [];
  };
}

describe('payroll setup', () => {
  it('reads codes, prefixes and ranges of equal length, and journal codes', () => {
    const settings = parsePayrollSettings({ accounts: '4120, 41*; 4100-4199\n1740-1749', journals: 'lohn, PAY_1' });
    assert.deepEqual(settings.accounts, [
      { kind: 'exact', code: '4120' },
      { kind: 'prefix', prefix: '41' },
      { kind: 'range', from: '4100', to: '4199' },
      { kind: 'range', from: '1740', to: '1749' },
    ]);
    assert.deepEqual(settings.journals, ['LOHN', 'PAY_1']);
    assert.deepEqual(settings.invalid, []);
    assert.equal(payrollSetupNotice(settings), undefined);
  });

  it('keeps entries that are no code as invalid, and treats empty as not configured', () => {
    const settings = parsePayrollSettings({ accounts: '4100-41999, 41%, ', journals: '' });
    assert.equal(settings.accounts, undefined);
    assert.equal(settings.journals, undefined);
    assert.deepEqual(settings.invalid, ['4100-41999', '41%']);
  });

  it('shows a notice while configured codes match nothing', () => {
    const settings = parsePayrollSettings({ accounts: '9999', journals: 'LOHN' });
    assert.equal(payrollSetupNotice(settings), undefined);
    const notice = payrollSetupNotice(settings, { accounts: true, journals: false });
    assert.equal(notice?.state, 'needs_action');
    assert.match(notice?.detail ?? '', /odoo_payroll_accounts/);
  });

  it('shows a setup notice while payroll is recognised by name', () => {
    const notice = payrollSetupNotice(parsePayrollSettings({ accounts: '', journals: 'LOHN' }));
    assert.equal(notice?.state, 'needs_action');
    assert.match(notice?.detail ?? '', /odoo_payroll_accounts/);
    assert.doesNotMatch(notice?.detail ?? '', /odoo_payroll_journals/);
    assert.equal(payrollSetupNotice(parsePayrollSettings({ accounts: 'x?', journals: 'LOHN' }))?.state, 'needs_action');
  });

  it('restores the notice, not ok, once the connection is fine again', () => {
    const reported: unknown[] = [];
    const notice = payrollSetupNotice(parsePayrollSettings({ accounts: '', journals: '' }));
    const observer = createAuthStatusReporter({ report: (s) => void reported.push(s), clear: () => undefined }, () => notice);
    observer.onAuthRejected();
    observer.onAuthAccepted();
    assert.deepEqual(reported, [{ state: 'error' }, notice]);
  });

  it('reads the Odoo major version', () => {
    assert.equal(odooMajorVersion({ server_version_info: [16, 0, 0, 'final', 0] }), 16);
    assert.equal(odooMajorVersion({ server_version: 'saas~17.2+e' }), 17);
    assert.equal(odooMajorVersion({}), undefined);
  });
});

describe('the accounting filter', () => {
  it('excludes configured accounts and journals, and every entry touching them (Odoo 17: no private partners)', async () => {
    const { client, sent } = fakeOdoo(odooAnswers());
    const filter = new AccountingExclusions({ client, settings: parsePayrollSettings({ accounts: '4100-4199, 1740', journals: 'LOHN' }) });
    assert.deepEqual(await filter.pinsFor('account.account'), [['id', 'not in', [1, 3, 4]]]);
    assert.deepEqual(await filter.pinsFor('account.journal'), [['id', 'not in', [11]]]);
    assert.deepEqual(await filter.pinsFor('account.move.line'), [
      ['move_id', 'not in', [100, 101]],
      ['account_id', 'not in', [1, 3, 4]],
      ['journal_id', 'not in', [11]],
    ]);
    assert.deepEqual(await filter.pinsFor('res.partner'), []);
    assert.equal(await filter.pinsFor('res.currency'), undefined);
    const moves = sent.find((s) => s.model === 'account.move');
    assert.deepEqual(moves?.positionalArgs[0], ['|', ['journal_id', 'in', [11]], ['line_ids.account_id', 'in', [1, 3, 4]]]);
    // Odoo 17: no private-partner lookup (the private address is the employee's).
    assert.equal(sent.some((s) => s.model === 'res.partner' && JSON.stringify(s.positionalArgs).includes('private')), false);
  });

  it('recognises payroll accounts and journals by name when none are configured, not a Kraftwagen or Lohnfertigung', async () => {
    const { client } = fakeOdoo(odooAnswers());
    const filter = new AccountingExclusions({ client, settings: parsePayrollSettings({ accounts: '', journals: '' }) });
    assert.deepEqual(await filter.pinsFor('account.account'), [['id', 'not in', [1, 3, 4]]]);
    assert.deepEqual(await filter.pinsFor('account.journal'), [['id', 'not in', [11]]]);
  });

  it('recognises by name in addition to wrong codes, and reports codes that match nothing', async () => {
    const { client } = fakeOdoo(odooAnswers());
    const reported: unknown[] = [];
    const filter = new AccountingExclusions({
      client,
      settings: parsePayrollSettings({ accounts: '9999', journals: 'XX' }),
      onUnmatched: (u) => void reported.push(u),
    });
    assert.deepEqual(await filter.pinsFor('account.account'), [['id', 'not in', [1, 3, 4]]]);
    assert.deepEqual(await filter.pinsFor('account.journal'), [['id', 'not in', [11]]]);
    assert.deepEqual(reported, [{ accounts: true, journals: true }]);
  });

  it('Odoo 16: excludes private partners and home addresses that serve as nothing else', async () => {
    const { client, sent } = fakeOdoo(odooAnswers(), '16.0');
    const filter = new AccountingExclusions({ client, settings: parsePayrollSettings({ accounts: '4120', journals: 'LOHN' }) });
    assert.deepEqual(await filter.pinsFor('res.partner'), [['id', 'not in', [50, 51]]]);
    const only = sent.find((s) => s.model === 'res.partner' && JSON.stringify(s.positionalArgs).includes('is_company'));
    assert.deepEqual(only?.positionalArgs[0], [['id', 'in', [51, 52]], ['user_ids', '=', false], ['is_company', '=', false]]);
    for (const s of sent.filter((x) => (x.model === 'res.partner' || x.model === 'hr.employee') && x.method !== 'fields_get')) {
      assert.deepEqual(s.kwargs['context'], { active_test: false }, 'archived records count as well');
    }
    assert.deepEqual(await filter.pinsFor('account.payment'), [
      ['move_id', 'not in', [100, 101]],
      ['journal_id', 'not in', [11]],
      ['partner_id', 'not in', [50, 51]],
    ]);
  });

  it('Odoo 16 without the HR app (from ir.model): private partners only, no employee lookup', async () => {
    const missing = fakeOdoo(odooAnswers({ hrInstalled: 0, homes: new Error("Odoo JSON-RPC error: Object hr.employee doesn't exist") }), '16.0');
    const filter = new AccountingExclusions({ client: missing.client, settings: parsePayrollSettings({ accounts: '4120', journals: 'LOHN' }) });
    assert.deepEqual(await filter.pinsFor('res.partner'), [['id', 'not in', [50]]]);
    assert.equal(missing.sent.some((s) => s.model === 'hr.employee' && s.method !== 'fields_get'), false);
    assert.deepEqual(missing.sent.find((s) => s.model === 'ir.model')?.positionalArgs, [[['model', '=', 'hr.employee']]]);
  });

  it('Odoo 16: any failing lookup refuses and is logged without data', async () => {
    for (const answers of [
      odooAnswers({ homes: new Error("Odoo JSON-RPC error: You are not allowed to access 'Employee' (hr.employee) records.") }),
      odooAnswers({ employeeSchemaFails: true, hrInstalled: new Error("Odoo JSON-RPC error: You are not allowed to access 'Models' (ir.model) records.") }),
    ]) {
      const logged: string[] = [];
      const { client } = fakeOdoo(answers, '16.0');
      const filter = new AccountingExclusions({ client, settings: parsePayrollSettings({ accounts: '4120', journals: 'LOHN' }), log: (m) => void logged.push(m) });
      await assert.rejects(filter.pinsFor('res.partner'));
      assert.equal(logged.length > 0, true);
      assert.match(logged[0] ?? '', /^\[odoo\] accounting filter: lookup of .* failed \(Error: /);
    }
  });

  it('narrows analytic lines by the journal item\'s entry too (Odoo 15 names the field move_id)', async () => {
    const settings = parsePayrollSettings({ accounts: '4120', journals: 'LOHN' });
    const v17 = new AccountingExclusions({ client: fakeOdoo(odooAnswers()).client, settings });
    assert.deepEqual(await v17.pinsFor('account.analytic.line'), [
      ['general_account_id', 'not in', [1, 3, 4]],
      '|',
      ['move_line_id', '=', false],
      ['move_line_id.move_id', 'not in', [100, 101]],
    ]);
    const v15 = new AccountingExclusions({ client: fakeOdoo(odooAnswers({ privates: [], homeOnly: [], analyticItem: 'move_id' }), '15.0').client, settings });
    const pins = await v15.pinsFor('account.analytic.line');
    assert.deepEqual(pins?.slice(-3), ['|', ['move_id', '=', false], ['move_id.move_id', 'not in', [100, 101]]]);
  });

  it('refuses analytic lines when the schema names no journal item field, and narrows items by their entry\'s partner (Odoo 16)', async () => {
    const settings = parsePayrollSettings({ accounts: '4120', journals: 'LOHN' });
    const unknown = new AccountingExclusions({ client: fakeOdoo(odooAnswers({ analyticItem: 'other_id' })).client, settings });
    await assert.rejects(unknown.pinsFor('account.analytic.line'));
    const v16 = new AccountingExclusions({ client: fakeOdoo(odooAnswers(), '16.0').client, settings });
    const pins = await v16.pinsFor('account.move.line');
    assert.deepEqual(pins?.slice(-2), [['partner_id', 'not in', [50, 51]], ['move_id.partner_id', 'not in', [50, 51]]]);
  });

  it('leaves out entries in bank and cash journals that name an employee\'s work contact', async () => {
    const settings = parsePayrollSettings({ accounts: '4120', journals: 'LOHN' });
    const { client, sent } = fakeOdoo(odooAnswers({ moneyJournals: [20, 21], workContacts: [60, 61], userPartners: [61, 62] }));
    const filter = new AccountingExclusions({ client, settings });
    assert.deepEqual((await filter.pinsFor('account.payment'))?.[0], ['move_id', 'not in', [100, 101]]);
    const moves = sent.find((s) => s.model === 'account.move' && s.method === 'search');
    assert.deepEqual(moves?.positionalArgs[0], [
      '|',
      '|',
      ['journal_id', 'in', [11]],
      ['line_ids.account_id', 'in', [1, 3, 4]],
      '&',
      ['journal_id', 'in', [20, 21]],
      '|',
      ['partner_id', 'in', [60, 61, 62]],
      ['line_ids.partner_id', 'in', [60, 61, 62]],
    ]);
    const journals = sent.find((s) => s.model === 'account.journal' && s.method === 'search');
    assert.deepEqual(journals?.positionalArgs[0], [['type', 'in', ['bank', 'cash']]]);
    assert.deepEqual(journals?.kwargs['context'], { active_test: false });
  });

  it('refuses on Odoo 17 when employees\' work contacts are not readable (no HR read rights); Odoo 16 goes by users', async () => {
    const settings = parsePayrollSettings({ accounts: '4120', journals: 'LOHN' });
    const logged: string[] = [];
    const v17 = new AccountingExclusions({
      client: fakeOdoo(odooAnswers({ moneyJournals: [20], userPartners: [61], noWorkContactField: true })).client,
      settings,
      log: (m) => void logged.push(m),
    });
    await assert.rejects(v17.pinsFor('account.move'));
    assert.match(logged.join('\n'), /HR read rights/);
    // An unknown version counts as 17+.
    const unknown = new AccountingExclusions({
      client: fakeOdoo(odooAnswers({ moneyJournals: [20], noWorkContactField: true }), 'custom').client,
      settings,
    });
    await assert.rejects(unknown.pinsFor('account.move'));
    const { client, sent } = fakeOdoo(odooAnswers({ moneyJournals: [20], userPartners: [61], noWorkContactField: true }), '16.0');
    await new AccountingExclusions({ client, settings }).pinsFor('account.move');
    const moves = sent.find((s) => s.model === 'account.move' && s.method === 'search');
    assert.match(JSON.stringify(moves?.positionalArgs), /"partner_id","in",\[61\]/);
  });

  it('reads the contacts through the employees, and opens again as soon as the rights are there', async () => {
    const settings = parsePayrollSettings({ accounts: '4120', journals: 'LOHN' });
    let rights = false;
    const reported: boolean[] = [];
    const answers = odooAnswers({ moneyJournals: [20], workContacts: [60], userPartners: [62] });
    const { client, sent } = fakeOdoo((req) =>
      req.model === 'hr.employee' && req.method === 'fields_get' && !rights ? {} : answers(req),
    );
    const filter = new AccountingExclusions({ client, settings, onHrRights: (missing) => void reported.push(missing) });
    await assert.rejects(filter.pinsFor('account.move'));
    rights = true;
    await filter.pinsFor('account.move');
    assert.deepEqual(reported, [true, false]);
    const moves = sent.filter((s) => s.model === 'account.move' && s.method === 'search').at(-1);
    assert.match(JSON.stringify(moves?.positionalArgs), /"partner_id","in",\[60,62\]/);
    // No search across employee records from the partner side.
    assert.equal(sent.some((s) => s.model === 'res.partner' && JSON.stringify(s.positionalArgs).includes('employee_ids')), false);
  });

  it('tells the HR app by the employee schema first: no ir.model needed when it answers', async () => {
    const settings = parsePayrollSettings({ accounts: '4120', journals: 'LOHN' });
    const noModels = new Error("Odoo JSON-RPC error: You are not allowed to access 'Models' (ir.model) records.");
    const reported: boolean[] = [];
    // A billing user without access to ir.model, HR app installed (17): the filter runs.
    const withHr = fakeOdoo(odooAnswers({ hrInstalled: noModels, moneyJournals: [20], workContacts: [60] }));
    const runs = new AccountingExclusions({ client: withHr.client, settings, onHrRights: (m) => void reported.push(m) });
    assert.deepEqual((await runs.pinsFor('account.payment'))?.[0], ['move_id', 'not in', [100, 101]]);
    assert.equal(withHr.sent.some((s) => s.model === 'ir.model'), false);
    assert.deepEqual(reported, [false]);
    // No HR app and no access to ir.model: whether employees exist cannot be told.
    const refused: boolean[] = [];
    const neither = fakeOdoo(odooAnswers({ employeeSchemaFails: true, hrInstalled: noModels }));
    await assert.rejects(new AccountingExclusions({ client: neither.client, settings, onHrRights: (m) => void refused.push(m) }).pinsFor('account.move'));
    assert.deepEqual(refused, [true]);
    // No HR app, ir.model readable: the filter runs without employees.
    const noHr = fakeOdoo(odooAnswers({ hrInstalled: 0, moneyJournals: [20], workContacts: [60] }));
    await new AccountingExclusions({ client: noHr.client, settings }).pinsFor('account.move');
    assert.equal(noHr.sent.some((s) => s.model === 'hr.employee' && s.method === 'search_read'), false);
  });

  it('without the HR app there are no employee contacts to leave out', async () => {
    const settings = parsePayrollSettings({ accounts: '4120', journals: 'LOHN' });
    const { client, sent } = fakeOdoo(odooAnswers({ hrInstalled: 0, moneyJournals: [20], workContacts: [60], userPartners: [61] }));
    await new AccountingExclusions({ client, settings }).pinsFor('account.move');
    const moves = sent.find((s) => s.model === 'account.move' && s.method === 'search');
    assert.doesNotMatch(JSON.stringify(moves?.positionalArgs), /partner_id/);
    assert.equal(sent.some((s) => s.model === 'hr.employee' && s.method !== 'fields_get'), false);
  });

  it('leaves timesheet lines (analytic lines with an employee) out when timesheets are installed', async () => {
    const settings = parsePayrollSettings({ accounts: '4120', journals: 'LOHN' });
    const withTimesheets = new AccountingExclusions({ client: fakeOdoo(odooAnswers({ timesheets: true })).client, settings });
    assert.deepEqual((await withTimesheets.pinsFor('account.analytic.line'))?.[0], ['employee_id', '=', false]);
    const without = new AccountingExclusions({ client: fakeOdoo(odooAnswers()).client, settings });
    assert.equal((await without.pinsFor('account.analytic.line'))?.some((t) => Array.isArray(t) && t[0] === 'employee_id'), false);
  });

  it('resolves accounts and journals once per interval, payroll entries on every read', async () => {
    let now = 0;
    const { client, sent } = fakeOdoo(odooAnswers());
    const filter = new AccountingExclusions({ client, settings: parsePayrollSettings({ accounts: '4120', journals: 'LOHN' }), now: () => now });
    await filter.pinsFor('account.move');
    await filter.pinsFor('account.move');
    const count = (model: string): number => sent.filter((s) => s.model === model).length;
    assert.equal(count('account.account'), 2, 'codes and names, once');
    assert.equal(count('account.move'), 2);
    now = STRUCTURE_TTL_MS;
    await filter.pinsFor('account.move');
    assert.equal(count('account.account'), 4);
  });

  it('tries again after a failed lookup', async () => {
    let fail = true;
    const { client } = fakeOdoo((req) => {
      if (fail && req.model === 'account.account') throw new Error('timeout');
      return odooAnswers()(req);
    });
    const filter = new AccountingExclusions({ client, settings: parsePayrollSettings({ accounts: '4120', journals: 'LOHN' }) });
    await assert.rejects(filter.pinsFor('account.account'));
    fail = false;
    assert.deepEqual(await filter.pinsFor('account.account'), [['id', 'not in', [1, 3, 4]]]);
  });
});

/** A filter with fixed conditions, for the scope's use of them. */
const PINS: AccountingFilter = {
  pinsFor: async (model) => (model === 'account.move.line' || model === 'account.move' || model === 'res.partner' ? [['account_id', 'not in', [1]]] : model === 'res.currency' ? undefined : []),
};

const SCHEMA: Record<string, Record<string, { type: string; relation?: string }>> = {
  'res.partner': {
    name: { type: 'char' },
    email: { type: 'char' },
    credit: { type: 'monetary' },
    total_due: { type: 'monetary' },
    invoice_ids: { type: 'one2many', relation: 'account.move' },
    country_id: { type: 'many2one', relation: 'res.country' },
    state_id: { type: 'many2one', relation: 'res.country.state' },
    bank_ids: { type: 'one2many', relation: 'res.partner.bank' },
  },
  'res.country': { code: { type: 'char' } },
  'res.country.state': { code: { type: 'char' } },
  'account.move': {
    name: { type: 'char' },
    move_type: { type: 'selection' },
    amount_residual: { type: 'monetary' },
    partner_bank_id: { type: 'many2one', relation: 'res.partner.bank' },
    line_ids: { type: 'one2many', relation: 'account.move.line' },
    partner_id: { type: 'many2one', relation: 'res.partner' },
    journal_id: { type: 'many2one', relation: 'account.journal' },
  },
  'account.move.line': {
    name: { type: 'char' },
    account_id: { type: 'many2one', relation: 'account.account' },
    move_id: { type: 'many2one', relation: 'account.move' },
    partner_id: { type: 'many2one', relation: 'res.partner' },
    balance: { type: 'monetary' },
  },
  'account.account': { code: { type: 'char' }, account_type: { type: 'selection' } },
  'account.journal': { code: { type: 'char' } },
  'account.analytic.account': {
    name: { type: 'char' },
    balance: { type: 'monetary' },
    partner_id: { type: 'many2one', relation: 'res.partner' },
    line_ids: { type: 'one2many', relation: 'account.analytic.line' },
  },
  'account.analytic.line': { move_line_id: { type: 'many2one', relation: 'account.move.line' }, general_account_id: { type: 'many2one', relation: 'account.account' } },
};

function scopeOdoo(): { client: OdooClient; sent: Sent[] } {
  return fakeOdoo((req) => {
    if (req.method === 'fields_get') return SCHEMA[req.model] ?? {};
    if (req.method === 'search' && JSON.stringify(req.positionalArgs[0] ?? null).includes('"id","in"')) return [3];
    return [];
  });
}

async function read(client: OdooClient, model: string, method: string, positionalArgs: unknown[], kwargs: Record<string, unknown> = {}, accountingFilter: AccountingFilter | null = PINS) {
  return executeOdoo(
    { scope: 'accounting', model, method, positionalArgs, kwargs },
    { client, entityRefBus: newBus(), ...(accountingFilter !== null ? { accountingFilter } : {}) },
  );
}

const records = (sent: Sent[]): Sent[] => sent.filter((s) => s.method !== 'fields_get');

describe('the accounting scope with the filter', () => {
  it('puts the conditions in front of every domain, also of a malformed one, in every place', async () => {
    const { client, sent } = scopeOdoo();
    await read(client, 'account.move.line', 'search_read', [[['balance', '>', 0]]], { fields: ['balance'] });
    await read(client, 'account.move.line', 'search_read', [], { domain: ['|', ['balance', '>', 0]], fields: ['balance'] });
    await read(client, 'account.move.line', 'search', [], { args: [['balance', '>', 0]] });
    await read(client, 'account.move.line', 'search_count', []);
    await read(client, 'account.move.line', 'read_group', [[], ['balance:sum'], ['account_id']]);
    const pin = ['account_id', 'not in', [1]];
    const [a, b, c, d, e] = records(sent);
    assert.deepEqual(a?.positionalArgs[0], [pin, ['balance', '>', 0]]);
    assert.deepEqual(b?.kwargs['domain'], [pin, '|', ['balance', '>', 0]]);
    assert.deepEqual(c?.kwargs['args'], [pin, ['balance', '>', 0]]);
    assert.deepEqual(d?.positionalArgs, [[pin]]);
    assert.deepEqual(e?.positionalArgs[0], [pin], 'no sum over the excluded lines');
  });

  it('drops the conditions from read_group groups (__domain)', async () => {
    const { client } = fakeOdoo((req) =>
      req.method === 'fields_get' ? (SCHEMA[req.model] ?? {}) : [{ account_id: [6, 'Bank'], balance: 1, __count: 1, __domain: [['account_id', 'not in', [1]], ['account_id', '=', 6]] }],
    );
    const outcome = await read(client, 'account.move.line', 'read_group', [[], ['balance:sum'], ['account_id']]);
    assert.equal(outcome.ok, true);
    if (outcome.ok) assert.deepEqual(outcome.result, [{ account_id: [6, 'Bank'], balance: 1, __count: 1 }]);
  });

  it('narrows the ids of read to the records the conditions keep', async () => {
    const { client, sent } = scopeOdoo();
    await read(client, 'account.move', 'read', [[2, 3, 4], ['name']]);
    const [check, readCall] = records(sent);
    assert.deepEqual(check?.positionalArgs[0], [['id', 'in', [2, 3, 4]], ['account_id', 'not in', [1]]]);
    assert.deepEqual(readCall?.positionalArgs, [[3], ['name']]);
    const refused = await read(client, 'account.move', 'read', [[2]], { ids: [4] });
    assert.equal(refused.ok, false);
  });

  it('refuses, without a request, when the filter is missing or fails; a model it does not narrow reads as before', async () => {
    const { client, sent } = scopeOdoo();
    const missing = await read(client, 'account.move', 'search_read', [[]], { fields: ['name'] }, null);
    const failing = await read(client, 'account.move', 'search_read', [[]], { fields: ['name'] }, { pinsFor: async () => { throw new Error('timeout'); } });
    for (const outcome of [missing, failing]) {
      assert.equal(outcome.ok, false);
      if (!outcome.ok) assert.deepEqual(outcome.error, { kind: 'filter_unavailable', model: 'account.move' });
    }
    assert.deepEqual(records(sent), []);
    assert.equal((await read(client, 'res.currency', 'search_read', [[]], { fields: ['name'] }, null)).ok, true);
  });

  it('follows no x2many path into a narrowed model but the lines of a journal entry', async () => {
    const { client } = scopeOdoo();
    const refused = await read(client, 'res.partner', 'search_count', [[['invoice_ids.line_ids.balance', '>', 1000]]]);
    assert.equal(refused.ok, false);
    if (!refused.ok) assert.equal(refused.error.kind, 'field_not_allowed');
    const allowed = await read(client, 'account.move', 'search_count', [[['line_ids.account_id.code', '=like', '84%']]]);
    assert.equal(allowed.ok, true);
  });

  it('names only who a record is behind a many2one the filter does not hold', async () => {
    const { client } = scopeOdoo();
    const refused: Array<[string, string]> = [
      ['account.analytic.account', 'partner_id.email'],
      ['account.analytic.line', 'move_line_id.partner_id.email'],
      ['account.move.line', 'move_id.partner_id.email'],
      ['account.move', 'line_ids.partner_id.email'],
      ['account.analytic.account', 'line_ids.name'],
    ];
    for (const [model, path] of refused) {
      const outcome = await read(client, model, 'search_count', [[[path, '=', 'x']]]);
      assert.equal(outcome.ok, false, `${model} ${path}`);
    }
    const passed: Array<[string, string]> = [
      ['account.analytic.account', 'partner_id.name'],
      ['account.analytic.line', 'move_line_id.name'],
      // The accounting agent's recipe "revenue by cost centre".
      ['account.analytic.line', 'move_line_id.move_id.move_type'],
      // ... and "aged receivables".
      ['account.move.line', 'account_id.account_type'],
      // Countries and states are master data of the scope.
      ['account.move', 'partner_id.country_id.code'],
      ['account.move.line', 'partner_id.state_id.code'],
      ['account.move.line', 'partner_id.email'],
      ['account.move.line', 'move_id.journal_id.code'],
      ['account.move', 'line_ids.account_id.code'],
      ['account.move', 'line_ids.partner_id.name'],
    ];
    for (const [model, path] of passed) {
      const outcome = await read(client, model, 'search_count', [[[path, '=', 'x']]]);
      assert.equal(outcome.ok, true, `${model} ${path}`);
    }
  });

  it('refuses a relation into a closed model at the end of a path, and keeps only its id in results', async () => {
    const { client, sent } = scopeOdoo();
    for (const [method, positionalArgs, kwargs] of [
      ['search_count', [[['partner_bank_id', '=like', 'DE89%']]], {}],
      ['search_count', [[['partner_bank_id', '=', 3]]], {}],
      ['search_read', [[]], { fields: ['name', 'partner_bank_id'] }],
      ['read_group', [[], ['__count'], ['partner_bank_id']], {}],
      ['search_read', [[]], { fields: ['name'], order: 'partner_bank_id' }],
    ] as const) {
      const outcome = await read(client, 'account.move', method, [...positionalArgs], { ...kwargs });
      assert.equal(outcome.ok, false, `${method} ${JSON.stringify(positionalArgs)} ${JSON.stringify(kwargs)}`);
    }
    const partner = await read(client, 'res.partner', 'search_count', [[['bank_ids', '=like', 'DE89%']]]);
    assert.equal(partner.ok, false);
    assert.deepEqual(records(sent), []);
    const full = fakeOdoo((req) =>
      req.method === 'fields_get' ? (SCHEMA[req.model] ?? {}) : [{ id: 1, name: 'INV/1', partner_bank_id: [3, 'DE89 3704 0044 0532 0130 00'] }],
    );
    const outcome = await read(full.client, 'account.move', 'search_read', [[]]);
    if (outcome.ok) assert.deepEqual(outcome.result, [{ id: 1, name: 'INV/1', partner_bank_id: 3 }]);
  });

  it('neither names nor returns totals Odoo computes over every journal item', async () => {
    const { client, sent } = scopeOdoo();
    for (const [model, method, positionalArgs, kwargs] of [
      ['res.partner', 'search_read', [[]], { fields: ['name', 'credit'] }],
      ['res.partner', 'search_read', [[]], { fields: ['name', 'total_due'] }],
      ['res.partner', 'search_count', [[['total_invoiced', '>', 1000]]], {}],
      ['account.move', 'search_count', [[['partner_id.debit', '>', 0]]], {}],
      ['account.analytic.account', 'search_read', [[]], { fields: ['name', 'balance'] }],
      ['res.partner', 'search_read', [[]], { fields: ['name'], order: 'credit desc' }],
    ] as const) {
      const outcome = await read(client, model, method, [...positionalArgs], { ...kwargs });
      assert.equal(outcome.ok, false, `${model} ${JSON.stringify(kwargs)} ${JSON.stringify(positionalArgs)}`);
    }
    assert.deepEqual(records(sent), []);
    const full = fakeOdoo((req) =>
      req.method === 'fields_get' ? (SCHEMA[req.model] ?? {}) : [{ id: 14, name: 'Azure Interior', credit: 1200, total_due: 300, email: 'info@example.com' }],
    );
    const outcome = await read(full.client, 'res.partner', 'search_read', [[]]);
    if (outcome.ok) assert.deepEqual(outcome.result, [{ id: 14, name: 'Azure Interior', email: 'info@example.com' }]);
    // Sums over the items the scope reads stay: open receivables per customer.
    const sums = await read(client, 'account.move', 'read_group', [[['move_type', '=', 'out_invoice']], ['amount_residual:sum'], ['partner_id']]);
    assert.equal(sums.ok, true);
  });

  it('leaves the HR and CRM scopes alone', async () => {
    let asked = 0;
    const counting: AccountingFilter = { pinsFor: async () => { asked += 1; return [['id', 'not in', [1]]]; } };
    const { client, sent } = fakeOdoo(() => []);
    await executeOdoo({ scope: 'crm', model: 'res.partner', method: 'search_read', positionalArgs: [[]], kwargs: { fields: ['name'] } }, { client, entityRefBus: newBus(), accountingFilter: counting });
    assert.equal(asked, 0);
    assert.deepEqual(records(sent)[0]?.positionalArgs, [[]]);
  });
});

describe('the entity sync', () => {
  function graph() {
    return { ingestEntities: async (rows: unknown[]) => ({ inserted: rows.length, updated: 0, skipped: 0 }) };
  }

  it('leaves excluded partners, accounts and journals out of the graph, and skips a model it cannot filter', async () => {
    const { client, sent } = fakeOdoo(() => []);
    const sync = new OdooEntitySync({
      odoo: client,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      graph: graph() as any,
      log: () => undefined,
      exclusions: {
        excludedIds: async (model) => {
          if (model === 'account.journal') throw new Error('timeout');
          return model === 'res.partner' ? [50] : [1];
        },
      },
    });
    const result = await sync.syncAll();
    const first = (model: string): unknown => (sent.find((s) => s.model === model)?.positionalArgs[0] as unknown[] | undefined)?.[0];
    assert.deepEqual(first('res.partner'), ['id', 'not in', [50]]);
    assert.deepEqual(first('account.account'), ['id', 'not in', [1]]);
    assert.equal(sent.some((s) => s.model === 'account.journal'), false);
    assert.ok(result.journals.error);
  });
});
