import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import type { NativeToolCallContext } from '@idaria/plugin-api';
import {
  buildOdooCrmToolkit,
  CRM_NON_PERSONAL_FIELDS,
  CrmDraftStore,
  type OdooClient,
  type OdooCrmTool,
} from '@idaria/integration-odoo';

// ADR 0430, issue #36 — the columns the CRM write tools propose as not
// personal. Every value that comes from a person, the model or Odoo carries
// MARK; a proposed column must never show it, in any result of its tool.

const MARK = 'ZZMARK';
const CRM_URL = 'http://host.docker.internal:8069';
const CALLER: NativeToolCallContext = {
  agentSlug: 'crm-agent',
  channelType: 'teams',
  conversationId: 'conv-1',
  callerPrincipalId: `user:${MARK}`,
  callerUserRef: { kind: 'teams', id: MARK, displayName: `Person ${MARK}` },
};
const OPPORTUNITY = {
  name: `Titel ${MARK}`,
  partner_id: 5,
  expected_revenue: 1000,
  date_deadline: '2027-01-31',
  description: `Beschreibung ${MARK}`,
};
const NOTE = { lead_id: 77, text: `Notiz ${MARK}` };

/** The duplicate search follows `stage_id.is_won` by this schema. */
const LEAD_FIELDS = {
  name: { type: 'char' },
  partner_id: { type: 'many2one', relation: 'res.partner' },
  stage_id: { type: 'many2one', relation: 'crm.stage' },
  expected_revenue: { type: 'monetary' },
};

type Row = Record<string, unknown>;
type OdooAnswer = 'ok' | 'refuses' | 'note_fails' | 'http_error';

function rpc(payload: Row): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, ...payload }), { status: 200 });
}

function answer(kind: OdooAnswer, service: string, method: string, kwMethod: unknown): Response {
  if (service === 'common') return rpc({ result: method === 'version' ? { server_version_info: [17, 0] } : 7 });
  if (kwMethod === 'search') return rpc({ result: [42] });
  if (kind === 'http_error' || (kind === 'note_fails' && kwMethod === 'message_post')) {
    return new Response(`failure ${MARK}`, { status: 500 });
  }
  if (kind === 'refuses') {
    return rpc({ error: { message: MARK, data: { name: 'odoo.exceptions.ValidationError', message: `Wert ${MARK}` } } });
  }
  return rpc({ result: kwMethod === 'create' ? 101 : 9001 });
}

/** The toolkit over a mocked Odoo, and every result row each tool returned. */
function harness(): {
  tools: ReadonlyMap<string, OdooCrmTool>;
  rows: Map<string, Row[]>;
  state: { turnId: string; odoo: OdooAnswer; readFails: boolean; now: number };
  run: (tool: string, input: unknown) => Promise<Row[]>;
} {
  const state = { turnId: 't1', odoo: 'ok' as OdooAnswer, readFails: false, now: Date.parse('2026-12-08T10:00:00Z') };
  const client = {
    getDb: async () => `db_${MARK}`,
    execute: async ({ model, method, positionalArgs }: { model: string; method: string; positionalArgs: unknown[] }) => {
      if (method === 'fields_get') return model === 'crm.lead' ? LEAD_FIELDS : {};
      if (model === 'crm.tag') return [42];
      if (state.readFails) throw new Error(`read ${MARK}`);
      if (method === 'search_read') return [{ id: 70, name: `Dublette ${MARK}`, partner_id: [5, `Kunde ${MARK}`], stage_id: [1, `Stufe ${MARK}`] }];
      const id = (positionalArgs[0] as number[])[0];
      if (model === 'res.partner') return id === 5 ? [{ id, display_name: `Kunde ${MARK}` }] : [];
      return id === 77 ? [{ id, name: `Chance ${MARK}`, partner_id: [5, `Kunde ${MARK}`] }] : [];
    },
  } as unknown as OdooClient;
  const fetchImpl = (async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const { params } = JSON.parse(String(init?.body)) as { params: { service: string; method: string; args: unknown[] } };
    return answer(state.odoo, params.service, params.method, params.args[4]);
  }) as typeof fetch;
  const toolkit = buildOdooCrmToolkit(
    { client, entityRefBus: { publish: () => undefined } },
    {
      drafts: new CrmDraftStore(() => state.now),
      turns: { current: () => ({ turnId: state.turnId, toolCall: CALLER }) },
      live: () => ({ writesEnabled: true, writeHosts: 'host.docker.internal:8069', crmUrl: CRM_URL, mainUrl: 'https://odoo.example.com' }),
      activationCrmUrl: CRM_URL,
      writeConnection: { fetchImpl, login: 'crm@example.com', apiKey: 'k', maxBytes: 500_000 },
      log: () => undefined,
      now: () => state.now,
    },
  );
  const tools = new Map(toolkit.tools.map((t) => [t.spec.name, t as OdooCrmTool]));
  const rows = new Map<string, Row[]>();
  const run = async (name: string, input: unknown): Promise<Row[]> => {
    const tool = tools.get(name);
    assert.ok(tool, `tool ${name} missing`);
    const parsed = JSON.parse(await tool.handle(input, CALLER)) as Row | Row[];
    const result = Array.isArray(parsed) ? parsed : [parsed];
    rows.set(name, [...(rows.get(name) ?? []), ...result]);
    return result;
  };
  return { tools, rows, state, run };
}

/** Previews, writes, a discard and refusals from input, reads, drafts and Odoo. */
async function everyKindOfResult(): Promise<Map<string, Row[]>> {
  const h = harness();
  const proposals = [
    ['odoo_crm_propose_opportunity', OPPORTUNITY],
    ['odoo_crm_propose_note', NOTE],
  ] as const;
  const codes = new Set<unknown>();
  const run = async (name: string, input: unknown): Promise<Row[]> => {
    const result = await h.run(name, input);
    codes.add(result[0]?.['code'] ?? result[0]?.['status'] ?? 'preview');
    return result;
  };
  let turn = 1;
  for (const [tool, input] of proposals) {
    for (const odoo of ['ok', 'note_fails', 'refuses', 'http_error'] as const) {
      h.state.odoo = odoo;
      await run(tool, input);
      await run('odoo_crm_confirm', {}); // same turn
      h.state.turnId = `t${String((turn += 1))}`;
      await run('odoo_crm_confirm', {});
    }
    await run(tool, input);
    await run(tool, input); // replaces the open draft
    await run('odoo_crm_discard', {});
    await run('odoo_crm_discard', {}); // nothing open
    await run(tool, { ...input, [MARK]: MARK });
    h.state.readFails = true;
    await run(tool, input);
    h.state.readFails = false;
  }
  await run('odoo_crm_propose_opportunity', { ...OPPORTUNITY, partner_id: 6 });
  await run('odoo_crm_propose_note', { ...NOTE, lead_id: 78 });
  await run('odoo_crm_confirm', { [MARK]: MARK });
  await run('odoo_crm_discard', { [MARK]: MARK });
  await run('odoo_crm_propose_note', NOTE);
  h.state.now += 24 * 60 * 60 * 1000;
  await run('odoo_crm_discard', {});
  // The sweep is only worth something if it reached these outcomes.
  for (const code of [
    'preview', 'written', 'discarded', 'invalid_input', 'crm_same_turn', 'crm_no_open_draft', 'crm_read_failed',
    'crm_partner_not_found', 'crm_lead_not_found', 'crm_odoo_refused', 'crm_outcome_unknown',
  ]) {
    assert.ok(codes.has(code), `no result with ${code}; got ${[...codes].join(', ')}`);
  }
  return h.rows;
}

describe('CRM write tools propose structural columns as not personal (ADR 0430, #36)', () => {
  it('each write tool carries its list, odoo_execute none', () => {
    const { tools } = harness();
    assert.deepEqual(
      Object.fromEntries([...tools].map(([name, tool]) => [name, tool.nonPersonalFields])),
      {
        odoo_execute: undefined,
        odoo_crm_propose_opportunity: ['feld', 'code', 'message'],
        odoo_crm_propose_note: ['feld', 'code', 'message'],
        odoo_crm_confirm: ['status', 'operation', 'record_model', 'code', 'message'],
        odoo_crm_discard: ['status', 'code', 'message'],
      },
    );
  });

  it('a proposed column never holds a value of a person, the model or Odoo', async () => {
    const rows = await everyKindOfResult();
    for (const [tool, columns] of Object.entries(CRM_NON_PERSONAL_FIELDS)) {
      for (const row of rows.get(tool) ?? []) {
        for (const column of columns) {
          assert.ok(!JSON.stringify(row[column] ?? null).includes(MARK), `${tool}/${column}: ${JSON.stringify(row)}`);
        }
      }
    }
    // Why `wert` is not proposed: the note text stands there.
    assert.ok(rows.get('odoo_crm_propose_note')?.some((r) => r['feld'] === 'Notiztext' && String(r['wert']).includes(MARK)));
  });

  it('every proposed column exists in a result of its tool', async () => {
    const rows = await everyKindOfResult();
    for (const [tool, columns] of Object.entries(CRM_NON_PERSONAL_FIELDS)) {
      for (const column of columns) {
        assert.ok(rows.get(tool)?.some((r) => typeof r[column] === 'string'), `${tool} never returns ${column}`);
      }
    }
  });

  it('no proposed column is declared as PII by the same tool', () => {
    for (const [name, tool] of harness().tools) {
      const pii = new Set((tool.piiFields ?? []).map((f) => f.path.replace(/^\[\]\./, '')));
      assert.deepEqual((tool.nonPersonalFields ?? []).filter((c) => pii.has(c)), [], name);
    }
  });
});
