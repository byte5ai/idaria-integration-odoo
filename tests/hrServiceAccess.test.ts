/**
 * ADR 0424 — HR data leaves the integration through the HR plugin only: other
 * consumers get `odoo.client` without HR models and no HR toolkit services.
 * The consumer is the one the kernel names (`perCallerService`).
 */
import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { resolvePerCallerService } from '@idaria/plugin-api';
import {
  HR_MODEL_NOT_AVAILABLE,
  HR_PLUGIN_ID,
  HrModelNotAvailableError,
  hrPluginOnlyService,
  isHrModel,
  odooClientService,
  type OdooClient,
} from '@idaria/integration-odoo';

const caller = (pluginId: string) => ({ agentId: pluginId, pluginId });

function recordingClient(): { client: OdooClient; models: string[] } {
  const models: string[] = [];
  const client = {
    sessionMarker: 'shared',
    execute: async ({ model }: { model: string }) => {
      models.push(model);
      return [{ id: 1 }];
    },
    version: async function (this: { sessionMarker: string }) {
      return { server_version: this.sessionMarker };
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any as OdooClient;
  return { client, models };
}

const request = (model: string) => ({ model, method: 'search_read', positionalArgs: [[]], kwargs: { fields: ['name'] } });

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

describe('odoo.client per consumer', () => {
  it('gives the HR plugin the full client', async () => {
    const { client, models } = recordingClient();
    const forHr = resolvePerCallerService(odooClientService(client), caller(HR_PLUGIN_ID));
    assert.equal(forHr, client);
    await forHr.execute(request('hr.employee'));
    assert.deepEqual(models, ['hr.employee']);
  });

  it('refuses HR models to any other plugin before a request leaves', async () => {
    const { client, models } = recordingClient();
    const forOther = resolvePerCallerService(odooClientService(client), caller('@acme/reports'));
    for (const model of ['hr.employee', 'hr.leave', 'hr.payslip', 'resource.calendar']) {
      await assert.rejects(forOther.execute(request(model)), (err: unknown) => {
        assert.ok(err instanceof HrModelNotAvailableError);
        assert.equal((err as HrModelNotAvailableError).code, HR_MODEL_NOT_AVAILABLE);
        return true;
      });
    }
    for (const method of ['read', 'search', 'search_count', 'read_group']) {
      await assert.rejects(forOther.execute({ ...request('hr.leave'), method }), HrModelNotAvailableError, method);
    }
    assert.deepEqual(models, [], 'no HR request reached Odoo');
    await forOther.execute(request('account.move'));
    assert.deepEqual(models, ['account.move']);
  });

  it('lets the schema of an HR model through (fields_get, no records)', async () => {
    const { client, models } = recordingClient();
    const forKernel = resolvePerCallerService(odooClientService(client), caller('core'));
    await forKernel.execute({ model: 'hr.employee', method: 'fields_get', positionalArgs: [], kwargs: { attributes: ['type', 'relation'] } });
    assert.deepEqual(models, ['hr.employee']);
  });

  it('keeps the other members of the shared client, bound to it', async () => {
    const { client } = recordingClient();
    const forOther = resolvePerCallerService(odooClientService(client), caller('@idaria/agent-odoo-accounting'));
    assert.deepEqual(await forOther.version(), { server_version: 'shared' });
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
