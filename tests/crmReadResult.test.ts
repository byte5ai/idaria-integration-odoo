import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { EntityRefBus } from '@idaria/plugin-api';
import {
  createOdooExecuteTool,
  executeOdoo,
  htmlToPlainText,
  OdooResponseCache,
} from '@idaria/integration-odoo';
import type { OdooClient } from '@idaria/integration-odoo';
import { turnContext } from './support/turnContext.js';
import { NO_ACCOUNTING_FILTER } from './support/accountingFilter.js';
import { schemaAnswer } from './support/schema.js';

// E2E finding B7: CRM read results show unset values as `null` (not Odoo's
// `false`) and note texts as plain text (not HTML). Accounting and HR stay raw.

interface Call {
  model: string;
  method: string;
  positionalArgs: unknown[];
  kwargs: Record<string, unknown>;
}

const newBus = (): EntityRefBus =>
  new EntityRefBus({ getCurrentTurnId: () => turnContext.currentTurnId() });

function stubClient(impl: (call: Call) => unknown, calls: Call[] = []): OdooClient {
  return {
    execute: async (req: Call) => {
      calls.push(req);
      return schemaAnswer(req.method, impl(req));
    },
    getDb: async () => 'db',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

const LEAD_FIELDS = {
  id: { type: 'integer', string: 'ID' },
  name: { type: 'char', string: 'Opportunity' },
  contact_name: { type: 'char', string: 'Contact Name' },
  partner_id: { type: 'many2one', relation: 'res.partner', string: 'Customer' },
  tag_ids: { type: 'many2many', relation: 'crm.tag', string: 'Tags' },
  date_deadline: { type: 'date', string: 'Expected Closing' },
  expected_revenue: { type: 'monetary', string: 'Expected Revenue' },
  active: { type: 'boolean', string: 'Active' },
  description: { type: 'html', string: 'Notes' },
};

const LEAD_ROW = {
  id: 48,
  name: 'Website-Relaunch',
  contact_name: false,
  partner_id: false,
  tag_ids: [],
  date_deadline: false,
  expected_revenue: 0,
  active: false,
  description: '<p>Budget <b>freigegeben</b></p><p>Start&nbsp;Q1</p>',
  x_studio_unknown: false,
};

function leadClient(calls: Call[], opts: { fieldsGet?: () => unknown } = {}): OdooClient {
  return stubClient((call) => {
    if (call.method === 'fields_get') return (opts.fieldsGet ?? (() => LEAD_FIELDS))();
    return [LEAD_ROW];
  }, calls);
}

describe('CRM read results — unset values (E2E B7)', () => {
  it('turns false into null for char, many2one and date fields, keeps boolean false', async () => {
    const calls: Call[] = [];
    const outcome = await executeOdoo(
      { scope: 'crm', model: 'crm.lead', method: 'search_read', positionalArgs: [[]], kwargs: { fields: Object.keys(LEAD_ROW) } },
      { client: leadClient(calls), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
    );
    assert.equal(outcome.ok, true);
    if (!outcome.ok) return;
    assert.deepEqual(outcome.result, [
      {
        id: 48,
        name: 'Website-Relaunch',
        contact_name: null,
        partner_id: null,
        partner_id_id: null,
        tag_ids: [],
        date_deadline: null,
        expected_revenue: 0,
        active: false,
        description: 'Budget freigegeben\nStart Q1',
        // A field fields_get does not know keeps Odoo's value.
        x_studio_unknown: false,
      },
    ]);
    const typesCall = calls.find((c) => c.method === 'fields_get');
    assert.deepEqual(typesCall?.model, 'crm.lead');
  });

  it('splits a many2one pair into the name in its column and the id in <field>_id (deliver_data)', async () => {
    const client = stubClient((call) =>
      call.method === 'fields_get' ? LEAD_FIELDS : [{ id: 48, partner_id: [14, 'Azure Interior'], name: 'X' }],
    );
    const outcome = await executeOdoo(
      { scope: 'crm', model: 'crm.lead', method: 'search_read', positionalArgs: [[]], kwargs: { fields: ['partner_id', 'name'] } },
      { client, entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
    );
    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      assert.deepEqual(outcome.result, [{ id: 48, partner_id: 'Azure Interior', partner_id_id: 14, name: 'X' }]);
      assert.deepEqual(Object.keys((outcome.result as Array<Record<string, unknown>>)[0] ?? {}), ['id', 'partner_id', 'partner_id_id', 'name']);
    }
  });

  it('with withIds: false the name stays in its column and the <field>_id column is left out (deliver_data table)', async () => {
    const client = stubClient((call) =>
      call.method === 'fields_get'
        ? LEAD_FIELDS
        : [
            { id: 48, partner_id: [14, 'Azure Interior'], name: 'X' },
            { id: 49, partner_id: false, name: 'Y' },
          ],
    );
    const outcome = await executeOdoo(
      { scope: 'crm', model: 'crm.lead', method: 'search_read', positionalArgs: [[]], kwargs: { fields: ['partner_id', 'name'] }, withIds: false },
      { client, entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
    );
    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      assert.deepEqual(outcome.result, [
        { id: 48, partner_id: 'Azure Interior', name: 'X' },
        { id: 49, partner_id: null, name: 'Y' },
      ]);
    }
  });

  it('the CRM odoo_execute takes with_ids: false and keeps the declared PII columns', async () => {
    const tool = createOdooExecuteTool('crm', { client: leadClient([]), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER });
    const withIds = JSON.parse(await tool.handle({ model: 'crm.lead', method: 'search_read', positional_args: [[]], kwargs: { fields: ['partner_id'] } })) as Array<Record<string, unknown>>;
    assert.ok('partner_id_id' in (withIds[0] ?? {}), 'default keeps the id column');
    const names = JSON.parse(await tool.handle({ model: 'crm.lead', method: 'search_read', positional_args: [[]], kwargs: { fields: ['partner_id'] }, with_ids: false })) as Array<Record<string, unknown>>;
    assert.ok(!Object.keys(names[0] ?? {}).some((k) => k.endsWith('_id_id')), 'no <field>_id columns');
    assert.ok('partner_id' in (names[0] ?? {}));
    const paths = (tool.piiFields ?? []).map((f) => f.path);
    assert.ok(paths.includes('[].partner_id'), 'the declared label column is unchanged');
    assert.equal(tool.piiFields?.find((f) => f.path === '[].partner_id')?.idPath, '[].partner_id_id');
    const props = (tool.spec.input_schema as { properties: Record<string, unknown> }).properties;
    assert.ok('with_ids' in props);
    const accounting = createOdooExecuteTool('accounting', { client: leadClient([]), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER });
    assert.ok(!('with_ids' in (accounting.spec.input_schema as { properties: Record<string, unknown> }).properties));
  });

  it('keeps the pair when the record already has a field named <field>_id', async () => {
    const types = { ...LEAD_FIELDS, partner_id_id: { type: 'integer' } };
    const row = { id: 48, partner_id: [14, 'Azure Interior'], partner_id_id: 7 };
    const client = stubClient((call) => (call.method === 'fields_get' ? types : [row]));
    const outcome = await executeOdoo(
      { scope: 'crm', model: 'crm.lead', method: 'read', positionalArgs: [[48]], kwargs: {} },
      { client, entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
    );
    assert.equal(outcome.ok, true);
    if (outcome.ok) assert.deepEqual(outcome.result, [row]);
  });

  it('normalises read the same way', async () => {
    const outcome = await executeOdoo(
      { scope: 'crm', model: 'crm.lead', method: 'read', positionalArgs: [[48]], kwargs: { fields: ['contact_name', 'active'] } },
      { client: leadClient([]), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
    );
    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      const [row] = outcome.result as Array<Record<string, unknown>>;
      assert.equal(row?.['contact_name'], null);
      assert.equal(row?.['active'], false);
    }
  });

  it('reads the field types once per model through the response cache', async () => {
    const calls: Call[] = [];
    const deps = { client: leadClient(calls), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER, responseCache: new OdooResponseCache() };
    for (let i = 0; i < 3; i += 1) {
      await executeOdoo(
        { scope: 'crm', model: 'crm.lead', method: 'search_read', positionalArgs: [[]], kwargs: { fields: ['contact_name'] } },
        deps,
      );
    }
    assert.equal(calls.filter((c) => c.method === 'fields_get').length, 1);
    assert.equal(calls.filter((c) => c.method === 'search_read').length, 3);
  });

  it('reads nothing when fields_get fails: the paths cannot be checked (fail closed)', async () => {
    const outcome = await executeOdoo(
      { scope: 'crm', model: 'crm.lead', method: 'search_read', positionalArgs: [[]], kwargs: { fields: ['contact_name'] } },
      {
        client: leadClient([], {
          fieldsGet: () => {
            throw new Error('AccessError');
          },
        }),
        entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER,
      },
    );
    assert.equal(outcome.ok, false);
  });

  it('does not read field types for an empty result, search_count or fields_get', async () => {
    for (const [method, result] of [
      ['search_read', []],
      ['search_count', 0],
      ['search', []],
    ] as Array<[string, unknown]>) {
      const calls: Call[] = [];
      await executeOdoo(
        { scope: 'crm', model: 'crm.lead', method, positionalArgs: [[]], kwargs: {} },
        { client: stubClient(() => result, calls), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
      );
      // At most one schema read: the path check, never the field types.
      assert.deepEqual(calls.filter((c) => c.method !== 'fields_get').map((c) => c.method), [method], method);
      assert.ok(calls.filter((c) => c.method === 'fields_get').length <= 1, method);
    }
  });

  it('the CRM odoo_execute shows null, keeps its column names and its PII declaration', async () => {
    const tool = createOdooExecuteTool('crm', { client: leadClient([]), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER });
    const answer = await tool.handle({ model: 'crm.lead', method: 'search_read', positional_args: [[]], kwargs: { fields: ['contact_name', 'partner_id'] } });
    const [row] = JSON.parse(answer) as Array<Record<string, unknown>>;
    assert.deepEqual(Object.keys(row ?? {}).sort(), [...Object.keys(LEAD_ROW), 'partner_id_id'].sort());
    assert.equal(row?.['contact_name'], null);
    assert.ok(!answer.includes('"contact_name":false'));
    const paths = (tool.piiFields ?? []).map((f) => f.path);
    assert.ok(paths.includes('[].partner_id'));
    assert.ok(paths.includes('[].contact_name'));
    assert.ok(!paths.includes('[].body'), 'the note text stays undeclared (non_personal_fields decides)');
  });
});

describe('CRM read results — note texts (E2E B7)', () => {
  const PIN = [['model', '=', 'crm.lead'], ['res_id', '=', 48]];

  it('gives mail.message bodies as plain text and an unset author as null, without fields_get', async () => {
    const calls: Call[] = [];
    const client = stubClient((call) => {
      if (call.model === 'ir.model.data') return ['mail.message.subtype', 2];
      return [
        {
          id: 129,
          body: '<p>Kunde ruft zur&uuml;ck.<br>Angebot &amp; Termin &#8222;bis Freitag&#8220;</p><ul><li>Budget</li><li>Start</li></ul>',
          author_id: false,
          subtype_id: [2, 'Note'],
          message_type: 'comment',
          model: 'crm.lead',
        },
      ];
    }, calls);
    const outcome = await executeOdoo(
      { scope: 'crm', model: 'mail.message', method: 'search_read', positionalArgs: [PIN], kwargs: { fields: ['id', 'body', 'author_id'] } },
      { client, entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
    );
    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      assert.deepEqual(outcome.result, [
        { id: 129, body: 'Kunde ruft zurück.\nAngebot & Termin „bis Freitag“\n- Budget\n- Start', author_id: null, author_id_id: null },
      ]);
    }
    assert.ok(!calls.some((c) => c.method === 'fields_get'));
  });
});

describe('Accounting and HR read results stay as Odoo sends them (B7 regression)', () => {
  for (const [scope, model, row] of [
    ['accounting', 'res.partner', { id: 7, name: 'ACME', email: false, parent_id: false, comment: '<p>Kunde</p>' }],
    ['accounting', 'account.move', { id: 9, partner_id: false, narration: '<p>Text</p>', payment_state: false }],
    ['hr', 'hr.employee', { id: 3, name: 'Jane', parent_id: false, work_email: false }],
  ] as Array<['accounting' | 'hr', string, Record<string, unknown>]>) {
    it(`${scope} ${model}: false and HTML untouched, the schema read only for the path check`, async () => {
      const calls: Call[] = [];
      const outcome = await executeOdoo(
        { scope, model, method: 'search_read', positionalArgs: [[]], kwargs: { fields: Object.keys(row) } },
        { client: stubClient(() => [row], calls), entityRefBus: newBus(), accountingFilter: NO_ACCOUNTING_FILTER },
      );
      assert.equal(outcome.ok, true);
      if (outcome.ok) assert.deepEqual(outcome.result, [row]);
      assert.deepEqual(calls.filter((c) => c.method !== 'fields_get').map((c) => c.method), ['search_read']);
    });
  }
});

describe('htmlToPlainText', () => {
  const cases: Array<[string, string, string]> = [
    ['plain text stays', 'Rückruf am Montag', 'Rückruf am Montag'],
    ['paragraphs become lines', '<p>Eins</p><p>Zwei</p>', 'Eins\nZwei'],
    ['br becomes a line break', 'Eins<br>Zwei<br/>Drei<BR />Vier', 'Eins\nZwei\nDrei\nVier'],
    ['source line breaks are layout', '<p>ein\n   langer\tSatz</p>', 'ein langer Satz'],
    ['inline tags are removed', '<p>Das <b>ist</b> <a href="https://evil.example/x">wichtig</a></p>', 'Das ist wichtig'],
    ['images and their sources are dropped', '<p>Logo <img src="https://tracker.example/p.gif" alt="x"> hier</p>', 'Logo hier'],
    ['script and style vanish with their content', '<style>p{color:red}</style><p>Text</p><script>alert(1)</script>', 'Text'],
    ['comments vanish', '<p>A<!-- geheim -->B</p>', 'AB'],
    ['named entities', '&lt;Gr&ouml;&szlig;e&gt; &amp; &quot;Preis&quot; 5&nbsp;&euro;', '<Größe> & "Preis" 5 €'],
    ['numeric entities', '&#228;&#x00FC;&#X1F600;', 'äü😀'],
    ['invalid numeric entities become U+FFFD', '&#0;&#xD800;&#99999999;', '���'],
    ['unknown named entities stay', '&foo; &amp', '&foo; &amp'],
    ['decoded text is not parsed again', '&lt;b&gt;fett&lt;/b&gt;', '<b>fett</b>'],
    ['an unclosed tag at the end is dropped', '<p>Text</p><p class="x', 'Text'],
    ['an unclosed comment drops the rest', 'Vorher<!-- offen', 'Vorher'],
    ['a stray < stays text', 'a < b und 3<5', 'a < b und 3<5'],
    ['unclosed paragraphs still give lines', '<p>Eins<p>Zwei', 'Eins\nZwei'],
    ['table cells are separated', '<table><tr><td>A</td><td>B</td></tr><tr><td>C</td></tr></table>', 'A B\nC'],
    ['empty paragraphs leave no blank lines', '<p>A</p><p><br></p><p>B</p>', 'A\nB'],
    ['empty input', '', ''],
  ];
  for (const [label, html, text] of cases) {
    it(label, () => {
      assert.equal(htmlToPlainText(html), text);
    });
  }

  it('keeps the indices right after a character whose lower case is longer', () => {
    assert.equal(htmlToPlainText('İ<SCRIPT>x</SCRIPT>y<p>z'), 'İy\nz');
  });

  // No backtracking over markup: the first, regex-based version took 4 s for
  // 120 KB of unclosed `<p`.
  for (const [label, html] of [
    ['unclosed tags', ' <p'.repeat(400_000)],
    ['unclosed script', '<script>'.repeat(100_000)],
    ['script pairs', '<script>x</script>'.repeat(100_000)],
    ['unclosed comments', '<!--'.repeat(100_000)],
    ['stray <', 'a < b '.repeat(200_000)],
    ['open paragraphs', '<p>'.repeat(400_000)],
  ] as Array<[string, string]>) {
    it(`stays linear on ${label} (${String(html.length)} chars)`, () => {
      const started = Date.now();
      htmlToPlainText(html);
      // Generous for a throttled CI; the quadratic version needed minutes here.
      assert.ok(Date.now() - started < 5_000, `${String(Date.now() - started)} ms`);
    });
  }
});
