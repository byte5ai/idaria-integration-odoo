/**
 * ADR 0424, ADR 0440 — HR-scope reads publish no entity refs to the shared
 * knowledge graph: the graph is not partitioned by access scope, so a ref
 * would carry an HR record past `hr.records`. Other scopes publish as before.
 */
import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { EntityRefBus } from '@idaria/plugin-api';
import { createOdooExecuteTool, executeOdoo, type OdooClient } from '@idaria/integration-odoo';
import { turnContext } from './support/turnContext.js';
import { NO_ACCOUNTING_FILTER } from './support/accountingFilter.js';
import { schemaAnswer } from './support/schema.js';

const TURN = { turnId: 'turn-hr', turnDate: '2026-01-01' };

/** Answers `search` with ids and `read` / `search_read` with named records. */
function client(): OdooClient {
  return {
    execute: async ({ method }: { method: string }) =>
      schemaAnswer(method, method === 'search' ? [11, 12] : [{ id: 11, name: 'Record A' }, { id: 12, name: 'Record B' }]),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any as OdooClient;
}

const READS: ReadonlyArray<{ method: string; positionalArgs: unknown[]; kwargs: Record<string, unknown> }> = [
  { method: 'search', positionalArgs: [[]], kwargs: {} },
  { method: 'read', positionalArgs: [[11, 12]], kwargs: { fields: ['name'] } },
  { method: 'search_read', positionalArgs: [[]], kwargs: { fields: ['name'] } },
];

const HR_MODELS = ['hr.employee', 'hr.leave', 'hr.applicant', 'hr.department'];

/** The refs that reached the bus while `run` executed within a turn. */
async function published(run: (bus: EntityRefBus) => Promise<void>): Promise<unknown[]> {
  const bus = new EntityRefBus({ getCurrentTurnId: () => turnContext.currentTurnId() });
  const collection = bus.beginCollection(TURN.turnId);
  await turnContext.run(TURN, () => run(bus));
  return collection.drain();
}

describe('HR-scope reads publish no entity refs', () => {
  for (const model of HR_MODELS) {
    for (const read of READS) {
      it(`${model} ${read.method}: the read answers, the bus stays empty`, async () => {
        let answered = false;
        const refs = await published(async (bus) => {
          const outcome = await executeOdoo({ scope: 'hr', model, ...read }, { client: client(), entityRefBus: bus });
          answered = outcome.ok && Array.isArray(outcome.result) && outcome.result.length === 2;
        });
        assert.equal(answered, true);
        assert.deepEqual(refs, []);
      });
    }
  }

  it('the HR execute tool publishes none either', async () => {
    const refs = await published(async (bus) => {
      const tool = createOdooExecuteTool('hr', { client: client(), entityRefBus: bus });
      for (const read of READS) {
        const answer = await tool.handle({ model: 'hr.employee', method: read.method, positional_args: read.positionalArgs, kwargs: read.kwargs });
        assert.match(answer, /Record A|11/);
        assert.doesNotMatch(answer, /^Error/);
      }
    });
    assert.deepEqual(refs, []);
  });
});

describe('accounting-scope reads publish entity refs as before', () => {
  for (const read of READS) {
    it(`res.partner ${read.method}`, async () => {
      const refs = await published(async (bus) => {
        const outcome = await executeOdoo(
          { scope: 'accounting', model: 'res.partner', ...read },
          { client: client(), entityRefBus: bus, accountingFilter: NO_ACCOUNTING_FILTER },
        );
        assert.equal(outcome.ok, true);
      });
      assert.deepEqual(
        refs.map((r) => (r as { model: string; id: number }).id),
        [11, 12],
      );
      for (const ref of refs) assert.equal((ref as { model: string }).model, 'res.partner');
    });
  }
});
