/**
 * Every scope takes a fixed set of keyword arguments per method, and a
 * `context` with `lang`, `tz` and `active_test` only.
 */
import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { EntityRefBus } from '@idaria/plugin-api';
import { executeOdoo, type OdooClient } from '@idaria/integration-odoo';
import { turnContext } from './support/turnContext.js';
import { NO_ACCOUNTING_FILTER } from './support/accountingFilter.js';
import { schemaAnswer } from './support/schema.js';

function recording(): { client: OdooClient; sent: unknown[] } {
  const sent: unknown[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const client = {
    execute: async (req: { method: string }) => (sent.push(req), schemaAnswer(req.method, [])),
  } as any as OdooClient;
  return { client, sent };
}

const deps = (client: OdooClient) => ({
  client,
  entityRefBus: new EntityRefBus({ getCurrentTurnId: () => turnContext.currentTurnId() }),
  accountingFilter: NO_ACCOUNTING_FILTER,
});

const SCOPES = [
  { scope: 'accounting' as const, model: 'res.currency' },
  { scope: 'hr' as const, model: 'hr.department' },
  { scope: 'crm' as const, model: 'crm.stage' },
];

describe('keyword arguments and context, in every scope', () => {
  it('refuses a keyword the method does not take, and a context beyond lang, tz and active_test, before any request', async () => {
    for (const { scope, model } of SCOPES) {
      for (const [method, kwargs] of [
        ['search_read', { fields: ['name'], load: '' }],
        ['search_read', { fields: ['name'], context: { show_address: true } }],
        ['search_read', { fields: ['name'], context: { lang: 'de_DE', show_email: true } }],
        ['search_read', { fields: ['name'], context: { active_test: 'no' } }],
        ['search_read', { fields: ['name'], context: 'de_DE' }],
        ['read', { fields: ['name'], offset: 1 }],
        ['read_group', { fields: ['__count'], groupby: ['name'], domain: [], context: { group_by_no_leaf: true } }],
      ] as const) {
        const { client, sent } = recording();
        const outcome = await executeOdoo({ scope, model, method, positionalArgs: method === 'read' ? [[1]] : [], kwargs }, deps(client));
        assert.equal(outcome.ok, false, `${scope} ${method} ${JSON.stringify(kwargs)}`);
        if (!outcome.ok) assert.equal(outcome.error.kind, 'domain_not_allowed');
        assert.deepEqual(sent, []);
      }
    }
  });

  it('passes the keywords of each method and a context with lang, tz and active_test', async () => {
    for (const { scope, model } of SCOPES) {
      const { client } = recording();
      const outcome = await executeOdoo(
        {
          scope,
          model,
          method: 'search_read',
          positionalArgs: [],
          kwargs: { domain: [], fields: ['name'], offset: 0, limit: 5, order: 'name', context: { lang: 'de_DE', tz: 'Europe/Berlin', active_test: false } },
        },
        deps(client),
      );
      assert.equal(outcome.ok, true, scope);
    }
  });
});

describe('the schema decides what a read may hold', () => {
  const schema: Record<string, Record<string, { type: string; relation?: string }>> = {
    'crm.lead': {
      name: { type: 'char' },
      lead_properties: { type: 'properties' },
      partner_id: { type: 'many2one', relation: 'res.partner' },
      user_id: { type: 'many2one', relation: 'res.users' },
    },
    'account.analytic.account': { name: { type: 'char' }, partner_id: { type: 'many2one', relation: 'res.partner' } },
    'res.partner': { name: { type: 'char' } },
    'res.users': { name: { type: 'char' } },
  };
  function odoo(rows: unknown[], schemaFails = false): { client: OdooClient; sent: Array<{ method: string }> } {
    const sent: Array<{ method: string }> = [];
    const client = {
      execute: async (req: { model: string; method: string }) => {
        sent.push(req);
        if (req.method === 'fields_get') {
          if (schemaFails) throw new Error('timeout');
          return schema[req.model] ?? {};
        }
        return rows;
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any as OdooClient;
    return { client, sent };
  }

  it('reads nothing without fields and domain when the schema cannot be read', async () => {
    for (const { scope, model } of SCOPES) {
      const { client, sent } = odoo([{ id: 1 }], true);
      const outcome = await executeOdoo({ scope, model, method: 'search_read', positionalArgs: [], kwargs: {} }, deps(client));
      assert.equal(outcome.ok, false, scope);
      assert.deepEqual(sent.filter((s) => s.method !== 'fields_get'), [], scope);
    }
  });

  it('refuses a properties field and leaves it out of results', async () => {
    const { client } = odoo([{ id: 1, name: 'Workshop', lead_properties: [{ name: 'x', value: [3, 'DE89 …'] }] }]);
    const named = await executeOdoo({ scope: 'crm', model: 'crm.lead', method: 'search_read', positionalArgs: [[]], kwargs: { fields: ['name', 'lead_properties'] } }, deps(client));
    assert.equal(named.ok, false);
    const all = await executeOdoo({ scope: 'crm', model: 'crm.lead', method: 'search_read', positionalArgs: [[]], kwargs: {} }, deps(client));
    if (all.ok) assert.deepEqual(all.result, [{ id: 1, name: 'Workshop' }]);
  });

  it('filters a record named only by who it is on its name, not its display_name', async () => {
    const { client } = odoo([]);
    for (const [scope, model, path] of [
      ['crm', 'crm.lead', 'user_id.display_name'],
      ['accounting', 'account.analytic.account', 'partner_id.display_name'],
    ] as const) {
      const refused = await executeOdoo({ scope, model, method: 'search_count', positionalArgs: [[[path, 'ilike', 'x']]], kwargs: {} }, deps(client));
      assert.equal(refused.ok, false, path);
      const byName = path.replace('display_name', 'name');
      const passed = await executeOdoo({ scope, model, method: 'search_count', positionalArgs: [[[byName, 'ilike', 'x']]], kwargs: {} }, deps(client));
      assert.equal(passed.ok, true, byName);
    }
    // In fields a display_name is who the record is.
    const shown = await executeOdoo({ scope: 'crm', model: 'crm.lead', method: 'search_read', positionalArgs: [[]], kwargs: { fields: ['user_id.display_name'] } }, deps(client));
    assert.equal(shown.ok, true);
  });
});
