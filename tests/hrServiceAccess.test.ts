/**
 * ADR 0424 — HR data leaves the integration through the HR plugin only. Every
 * other consumer of `odoo.client` gets a frozen read-only facade over the
 * accounting scope (schema of HR models allowed), its own `odoo.cache`, and
 * no HR toolkit services. The consumer is the one the kernel names.
 */
import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { EntityRefBus, isPerCallerService, resolvePerCallerService } from '@idaria/plugin-api';
import {
  activate,
  HR_MODEL_NOT_AVAILABLE,
  HR_PLUGIN_ID,
  HrModelNotAvailableError,
  OdooRequestNotAllowedError,
  hrPluginOnlyService,
  isHrModel,
  odooCacheService,
  odooClientService,
  OdooResponseCache,
  type OdooClient,
} from '@idaria/integration-odoo';
import { turnContext } from './support/turnContext.js';
import { NO_ACCOUNTING_FILTER } from './support/accountingFilter.js';

const caller = (pluginId: string) => ({ agentId: pluginId, pluginId });
const bus = (): EntityRefBus => new EntityRefBus({ getCurrentTurnId: () => turnContext.currentTurnId() });

interface Sent {
  model: string;
  method: string;
  positionalArgs: unknown[];
  kwargs: Record<string, unknown>;
}

/** What `fields_get` answers per model: the relations a path follows. */
const SCHEMA: Record<string, Record<string, { type: string; relation?: string }>> = {
  'account.move': { name: { type: 'char' }, invoice_user_id: { type: 'many2one', relation: 'res.users' }, partner_id: { type: 'many2one', relation: 'res.partner' } },
  'account.move.line': { name: { type: 'char' }, move_id: { type: 'many2one', relation: 'account.move' }, expense_id: { type: 'many2one', relation: 'hr.expense' } },
  'account.analytic.line': { unit_amount: { type: 'float' }, employee_id: { type: 'many2one', relation: 'hr.employee' }, user_id: { type: 'many2one', relation: 'res.users' } },
  'res.partner': { name: { type: 'char' }, employee_ids: { type: 'one2many', relation: 'hr.employee' }, user_id: { type: 'many2one', relation: 'res.users' } },
  'hr.employee': { name: { type: 'char' }, wage: { type: 'monetary' }, gender: { type: 'selection' } },
  'hr.payslip': { name: { type: 'char' }, net_wage: { type: 'monetary' } },
};

/** Schema reads the facade or the path check made, by model. */
function schemaCalls(sent: Sent[]): string[] {
  return sent.filter((s) => s.method === 'fields_get').map((s) => s.model);
}

/** Record reads that reached Odoo (schema reads left out). */
function recordCalls(sent: Sent[]): Sent[] {
  return sent.filter((s) => s.method !== 'fields_get');
}

function recordingClient(): { client: OdooClient; sent: Sent[] } {
  const sent: Sent[] = [];
  const client = {
    apiKey: 'secret-key',
    execute: async (req: Sent) => {
      sent.push(req);
      return req.method === 'fields_get' ? (SCHEMA[req.model] ?? {}) : [{ id: 1, name: 'x' }];
    },
    executeOnce: async () => 'raw',
    version: async () => ({ server_version: '17.0' }),
    getDb: async () => 'db',
    getUid: async () => 2,
    checkCredentials: async () => undefined,
    invalidateSession: () => undefined,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any as OdooClient;
  return { client, sent };
}

const request = (model: string, method = 'search_read', kwargs: Record<string, unknown> = { fields: ['name'] }, positionalArgs: unknown[] = [[]]) =>
  ({ model, method, positionalArgs, kwargs });

function forOther(client: OdooClient) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return resolvePerCallerService(odooClientService(client, { entityRefBus: bus(), accountingFilter: NO_ACCOUNTING_FILTER }), caller('@acme/reports')) as any;
}

describe('HR models', () => {
  it('are every hr.* model and the HR whitelist', () => {
    for (const model of ['hr.employee', 'hr.leave', 'hr.payslip', 'hr.contract', 'resource.calendar', 'resource.calendar.leaves', 'hr.work.location']) {
      assert.equal(isHrModel(model), true, model);
    }
    for (const model of ['account.move', 'res.partner', 'crm.lead', 'res.currency']) {
      assert.equal(isHrModel(model), false, model);
    }
  });
});

describe('odoo.client for the HR plugin', () => {
  it('is the full client', () => {
    const { client } = recordingClient();
    assert.equal(resolvePerCallerService(odooClientService(client, { entityRefBus: bus(), accountingFilter: NO_ACCOUNTING_FILTER }), caller(HR_PLUGIN_ID)), client);
  });
});

describe('odoo.client for any other consumer', () => {
  it('is a frozen facade with exactly five members and no way to the client', () => {
    const { client } = recordingClient();
    const facade = forOther(client);
    assert.deepEqual(Object.keys(facade).sort(), ['checkCredentials', 'execute', 'getDb', 'getUid', 'version']);
    assert.ok(Object.isFrozen(facade));
    assert.equal(facade.apiKey, undefined);
    assert.equal(facade.executeOnce, undefined);
    assert.equal(Object.getPrototypeOf(facade), Object.prototype);
    assert.ok(!JSON.stringify(Object.values(facade).map(String)).includes('secret-key'));
  });

  it('reads accounting models through the allow-list', async () => {
    const { client, sent } = recordingClient();
    await forOther(client).execute(request('account.move'));
    await forOther(client).execute(request('res.partner'));
    assert.deepEqual(recordCalls(sent).map((s) => s.model), ['account.move', 'res.partner']);
  });

  it('refuses HR records before any request', async () => {
    const { client, sent } = recordingClient();
    for (const model of ['hr.employee', 'hr.leave', 'hr.payslip', 'resource.calendar']) {
      for (const method of ['search_read', 'read', 'search', 'search_count', 'read_group']) {
        await assert.rejects(forOther(client).execute(request(model, method)), (err: unknown) => {
          assert.ok(err instanceof HrModelNotAvailableError, `${model} ${method}`);
          assert.equal((err as HrModelNotAvailableError).code, HR_MODEL_NOT_AVAILABLE);
          return true;
        });
      }
    }
    assert.deepEqual(sent, []);
  });

  it('passes the schema of any model, red lines stripped, no records', async () => {
    const { client, sent } = recordingClient();
    const employee = (await forOther(client).execute(request('hr.employee', 'fields_get', {}, []))) as Record<string, unknown>;
    assert.ok('name' in employee && !('wage' in employee));
    const payslip = (await forOther(client).execute(request('hr.payslip', 'fields_get', { attributes: ['type', 'relation'] }, []))) as Record<string, unknown>;
    assert.ok('name' in payslip);
    assert.deepEqual(schemaCalls(sent), ['hr.employee', 'hr.payslip']);
    assert.deepEqual(recordCalls(sent), []);
  });

  it('refuses everything outside the allow-list: web_*, chatter, attachments, users, other models', async () => {
    const { client, sent } = recordingClient();
    const refused = [
      request('res.partner', 'web_search_read', { specification: { employee_ids: { fields: { private_email: {} } } } }),
      request('res.users', 'web_read', { specification: { employee_ids: {} } }, [[1]]),
      request('mail.message', 'search_read', { fields: ['body'] }, [[['model', '=', 'hr.contract']]]),
      request('mail.tracking.value', 'search_read'),
      request('ir.attachment', 'search_read', { fields: ['datas'] }, [[['res_model', '=', 'hr.employee']]]),
      request('res.users', 'read', { fields: ['private_street'] }, [[1]]),
      request('mail.activity', 'search_read'),
      request('calendar.event', 'search_read'),
      request('resource.resource', 'search_read'),
      request('account.move', 'write', {}, [[1], { name: 'x' }]),
    ];
    for (const req of refused) {
      await assert.rejects(forOther(client).execute(req), OdooRequestNotAllowedError, `${req.model} ${req.method}`);
    }
    assert.deepEqual(sent, []);
  });

  it('follows a path by the model its relation points to, and stops outside the accounting scope at who it is', async () => {
    const { client, sent } = recordingClient();
    const refused = [
      request('account.analytic.line', 'search_count', {}, [[['employee_id.wage', '>', 5000]]]),
      request('account.analytic.line', 'search_read', { fields: ['employee_id.private_email'] }),
      request('res.partner', 'search_read', { fields: ['name'] }, [[['employee_ids.department_id', '=', 3]]]),
      request('res.partner', 'search_read', { fields: ['name', 'private_street'] }),
      request('account.move.line', 'read_group', {}, [[], ['balance:sum'], ['expense_id.employee_id']]),
      request('res.partner', 'search_read', { fields: ['name'], order: 'employee_ids.gender desc' }),
      // Not named like an employee, but pointing into HR or users all the same.
      request('account.analytic.line', 'search_read', { fields: ['user_id.coach_id'] }),
      request('account.move', 'search_count', {}, [[['invoice_user_id.gender', '=', 'female']]]),
      request('account.move.line', 'search_read', { fields: ['expense_id.total_amount'] }),
      // A relation the schema does not know.
      request('account.move', 'search_read', { fields: ['payslip_ids.net_wage'] }),
    ];
    for (const req of refused) {
      await assert.rejects(forOther(client).execute(req), OdooRequestNotAllowedError, JSON.stringify(req));
    }
    assert.deepEqual(recordCalls(sent), []);
    // Who the person is stays readable; paths through accounting models are free.
    await forOther(client).execute(request('account.analytic.line', 'search_read', { fields: ['employee_id', 'employee_id.name', 'unit_amount'] }));
    await forOther(client).execute(request('account.move.line', 'search_read', { fields: ['name'] }, [[['move_id.partner_id.name', 'ilike', 'x']]]));
    assert.equal(recordCalls(sent).length, 2);
  });

  it('refuses a sub-domain (any / not any), and checks Odoo 16 `args`, `orderby` and aggregate fields', async () => {
    const { client, sent } = recordingClient();
    const refused = [
      request('res.partner', 'search_count', {}, [[['employee_ids', 'any', [['wage', '>', 5000]]]]]),
      request('res.partner', 'search_count', {}, [[['employee_ids', 'not any', [['gender', '=', 'male']]]]]),
      request('account.analytic.line', 'search_count', { args: [['employee_id.wage', '>', 5000]] }, []),
      request('account.analytic.line', 'read_group', { orderby: 'employee_id.wage desc' }, [[], ['unit_amount:sum'], ['employee_id']]),
      request('account.analytic.line', 'read_group', {}, [[], ['total:sum(employee_id.wage)'], ['employee_id']]),
      // Sub-domains without an access check, and any operator not on the allow-list.
      request('res.partner', 'search_count', {}, [[['employee_ids', 'any!', [['wage', '>', 5000]]]]]),
      request('res.partner', 'search_count', {}, [[['employee_ids', 'not any!', [['wage', '>', 5000]]]]]),
      request('account.move', 'search_count', {}, [[['partner_id', 'ANY', [['name', '=', 'x']]]]]),
      request('account.move', 'search_count', {}, [[['name', '<>', 'x']]]),
      // A value that is a list of lists, or an object.
      request('account.move', 'search_count', {}, [[['partner_id', 'in', [['employee_ids.wage', '>', 1]]]]]),
      request('account.move', 'search_count', {}, [[['partner_id', '=', { wage: 1 }]]]),
      // A domain that is not a list, wherever it sits.
      request('account.move', 'search_count', {}, ["[('partner_id.employee_ids.wage', '>', 1)]"]),
      request('account.move', 'search_count', { domain: "[('name', '=', 'x')]" }, []),
      request('account.move', 'search', { args: null }, []),
      request('account.move', 'search_read', { fields: ['name'] }, [[['name', '=', 'x', 'extra']]]),
      // read_group fields, groupings and order only in their exact forms.
      request('account.move.line', 'read_group', {}, [[], ['total:sum(balance) '], ['partner_id']]),
      request('account.move.line', 'read_group', {}, [[], ['x:sum(balance),y:max(employee_id.wage)'], ['partner_id']]),
      request('account.move.line', 'read_group', {}, [[], ['balance:sum'], ['partner_id:month:day']]),
      request('account.move.line', 'search_read', { fields: ['name'], order: 'name desc, (select 1)' }),
      request('account.move.line', 'search_read', { fields: 'name' }),
    ];
    for (const req of refused) {
      await assert.rejects(forOther(client).execute(req), OdooRequestNotAllowedError, JSON.stringify(req));
    }
    assert.deepEqual(recordCalls(sent), []);
  });

  it('passes the accepted forms of domains, aggregates, groupings and order', async () => {
    const { client, sent } = recordingClient();
    const passed = [
      request('account.move', 'search_count', {}, [['|', ['name', 'ilike', 'x'], '!', ['state', 'not in', ['draft', 'cancel']]]]),
      request('account.move', 'search_read', { fields: ['name'], order: 'date desc nulls last, name' }, [[['amount_total', '>=', 10], ['partner_id', 'child_of', 3]]]),
      request('account.move.line', 'read_group', { orderby: 'balance desc' }, [[['move_id.partner_id.name', '=ilike', 'x%']], ['balance', 'balance:sum', 'total:sum(balance)'], ['partner_id', 'date:month']]),
      request('account.move', 'search', {}, [[], 0, 5, 'date desc']),
    ];
    for (const req of passed) await forOther(client).execute(req);
    assert.equal(recordCalls(sent).length, passed.length);
  });

  it('checks and sends one copy of the request: no getter or toJSON changes it afterwards', async () => {
    const { client, sent } = recordingClient();
    let reads = 0;
    const tricky = {
      get model() {
        reads += 1;
        return reads === 1 ? 'account.move' : 'hr.employee';
      },
      method: 'search_read',
      positionalArgs: [[]],
      kwargs: { fields: ['name'] },
    };
    // The getter is read once; the value checked is the value sent.
    await forOther(client).execute(tricky);
    assert.equal(reads, 1);
    const withToJson = { ...request('account.move'), toJSON: () => request('hr.employee') };
    await forOther(client).execute(withToJson);
    assert.deepEqual(recordCalls(sent).map((r) => r.model), ['account.move', 'account.move']);
    // A function in the arguments cannot be copied: refused.
    const withFunction = request('account.move', 'search_read', { fields: ['name'], context: { f: () => 1 } });
    await assert.rejects(forOther(client).execute(withFunction), OdooRequestNotAllowedError);
    // A request that is no plain object: refused.
    await assert.rejects(forOther(client).execute(Object.create({ model: 'account.move' })), OdooRequestNotAllowedError);
    assert.equal(recordCalls(sent).length, 2);
  });
});

describe('odoo.cache per consumer', () => {
  it('gives every consumer a cache of its own', () => {
    const service = odooCacheService();
    const a = resolvePerCallerService(service, caller('@acme/a'));
    assert.ok(a instanceof OdooResponseCache);
  });
});

describe('HR toolkit services per consumer', () => {
  it('reach the HR plugin and nobody else', () => {
    const toolkit = { tools: [] };
    const service = hrPluginOnlyService(toolkit);
    assert.equal(resolvePerCallerService(service, caller(HR_PLUGIN_ID)), toolkit);
    assert.equal(resolvePerCallerService(service, caller('@idaria/agent-odoo-accounting')), undefined);
    assert.equal(resolvePerCallerService(service, caller('@acme/hr-agent')), undefined);
  });
});

describe('activate() publishes the services per consumer', () => {
  it('hands the HR plugin and another plugin what their caller id allows', async () => {
    const provided = new Map<string, unknown>();
    const services = {
      provide: (name: string, impl: unknown) => {
        provided.set(name, impl);
        return () => provided.delete(name);
      },
      get: (name: string) => (name === 'entityRefBus' ? bus() : undefined),
      getOptional: () => undefined,
      has: () => false,
    };
    const config: Record<string, unknown> = { odoo_url: 'https://odoo.example.test', odoo_login: 'bot@example.test' };
    const ctx = {
      agentId: '@idaria/integration-odoo',
      log: () => undefined,
      config: {
        get: (k: string) => config[k],
        require: (k: string) => {
          if (config[k] === undefined) throw new Error(`missing ${k}`);
          return config[k];
        },
      },
      secrets: { get: async () => 'key', require: async () => 'key', keys: async () => [] },
      http: { fetch: async () => new Response('{}') },
      status: { set: () => undefined, clear: () => undefined, report: () => undefined },
      tools: { register: () => () => undefined },
      jobs: { register: () => () => undefined },
      services,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
    const handle = await activate(ctx);
    for (const name of ['odoo.client', 'odoo.cache', 'odoo.executeTool.hr']) {
      assert.ok(isPerCallerService(provided.get(name)), `${name} is resolved per caller`);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const resolve = (name: string, id: string): any => resolvePerCallerService(provided.get(name) as never, caller(id));
    const hrClient = resolve('odoo.client', HR_PLUGIN_ID);
    const otherClient = resolve('odoo.client', '@acme/reports');
    assert.notEqual(hrClient, otherClient);
    assert.equal(typeof hrClient.invalidateSession, 'function', 'the HR plugin gets the client itself');
    assert.deepEqual(Object.keys(otherClient).sort(), ['checkCredentials', 'execute', 'getDb', 'getUid', 'version']);
    assert.ok(resolve('odoo.executeTool.hr', HR_PLUGIN_ID));
    assert.equal(resolve('odoo.executeTool.hr', '@acme/reports'), undefined);
    await handle.close?.();
  });
});
