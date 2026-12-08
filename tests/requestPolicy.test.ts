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
