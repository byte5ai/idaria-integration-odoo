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
// personal. Each of them holds only constants of the plugin: the exact values
// are listed per tool (VALUES), so a new one has to be reviewed here. Texts of
// a person, the model or Odoo carry MARK, which no proposed column may show.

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
    return rpc({ error: { message: MARK, data: { name: `odoo.exceptions.${MARK}`, message: `Wert ${MARK}` } } });
  }
  return rpc({ result: kwMethod === 'create' ? 101 : 9001 });
}

/** The toolkit over a mocked Odoo, and every result row each tool returned. */
function harness(): {
  tools: ReadonlyMap<string, OdooCrmTool>;
  rows: Map<string, Row[]>;
  state: { turnId: string; unattended: boolean; odoo: OdooAnswer; readFails: boolean; now: number };
  run: (tool: string, input: unknown) => Promise<Row[]>;
} {
  const state = { turnId: 't1', unattended: false, odoo: 'ok' as OdooAnswer, readFails: false, now: Date.parse('2026-12-08T10:00:00Z') };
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
      turns: { current: () => ({ turnId: state.turnId, mcpUnattended: state.unattended, toolCall: CALLER }) },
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

/** Previews, writes, discards and refusals from input, turn, reads, drafts and Odoo. */
async function everyKindOfResult(): Promise<Map<string, Row[]>> {
  const { rows, state, run } = harness();
  const proposals = [
    ['odoo_crm_propose_opportunity', OPPORTUNITY],
    ['odoo_crm_propose_note', NOTE],
  ] as const;
  const closing = ['odoo_crm_confirm', 'odoo_crm_discard'] as const;
  let turn = 1;
  const nextTurn = (): void => {
    state.turnId = `t${String((turn += 1))}`;
  };
  for (const [tool, input] of proposals) {
    for (const odoo of ['ok', 'note_fails', 'refuses', 'http_error'] as const) {
      state.odoo = odoo;
      await run(tool, input);
      await run('odoo_crm_confirm', {}); // same turn
      nextTurn();
      await run('odoo_crm_confirm', {});
    }
    await run(tool, input);
    await run(tool, input); // replaces the open draft
    await run('odoo_crm_discard', {});
    await run(tool, { ...input, [MARK]: MARK });
    state.readFails = true;
    await run(tool, input);
    state.readFails = false;
    for (const close of closing) {
      await run(tool, input);
      nextTurn();
      state.now += 24 * 60 * 60 * 1000;
      await run(close, {}); // expired
      await run(close, {}); // nothing open
    }
  }
  await run('odoo_crm_propose_opportunity', { ...OPPORTUNITY, partner_id: 6 });
  await run('odoo_crm_propose_note', { ...NOTE, lead_id: 78 });
  for (const close of closing) await run(close, { [MARK]: MARK });
  state.unattended = true;
  for (const [tool, input] of proposals) await run(tool, input);
  for (const close of closing) await run(close, {});
  return rows;
}

const CLOSING_LABELS = ['Status', 'Vorheriger Entwurf', 'Gültig bis', 'Nächster Schritt'];
const PROPOSE_CODES = ['invalid_input', 'crm_read_failed', 'crm_unattended'];
const CLOSE_CODES = ['invalid_input', 'crm_unattended', 'crm_no_open_draft', 'crm_draft_expired'];

/** Every value the sweep gives per proposed column; `message` goes by `code`. */
const VALUES: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  odoo_crm_propose_opportunity: {
    feld: [
      'Vorgang', 'Ziel', 'Titel', 'Kunde', 'Erwarteter Umsatz', 'Abschluss bis', 'Beschreibung', 'Typ', 'Stufe',
      'Verkäufer', 'Tag', 'Log-Notiz', 'Mögliche Dubletten', 'Mögliche Dublette', ...CLOSING_LABELS,
    ],
    code: [...PROPOSE_CODES, 'crm_partner_not_found'],
  },
  odoo_crm_propose_note: {
    feld: ['Vorgang', 'Ziel', 'Chance', 'Kunde', 'Notiztext', 'Letzte Zeile', ...CLOSING_LABELS],
    code: [...PROPOSE_CODES, 'crm_lead_not_found'],
  },
  odoo_crm_confirm: {
    status: ['written'],
    operation: ['create crm.lead (opportunity)', 'internal log note on crm.lead'],
    record_model: ['crm.lead'],
    code: [...CLOSE_CODES, 'crm_same_turn', 'crm_odoo_refused', 'crm_outcome_unknown'],
  },
  odoo_crm_discard: { status: ['discarded'], code: CLOSE_CODES },
};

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

  it('a proposed column holds the listed constants and nothing else', async () => {
    const rows = await everyKindOfResult();
    for (const [tool, columns] of Object.entries(CRM_NON_PERSONAL_FIELDS)) {
      for (const column of columns.filter((c) => c !== 'message')) {
        const seen = new Set((rows.get(tool) ?? []).map((r) => r[column]).filter((v) => v !== undefined));
        assert.deepEqual([...seen].sort(), [...(VALUES[tool]?.[column] ?? [])].sort(), `${tool}/${column}`);
      }
    }
    // The sweep also wrote an opportunity whose log note failed.
    assert.ok(rows.get('odoo_crm_confirm')?.some((r) => r['log_note_failed'] === true));
  });

  it('a message is one fixed sentence per code, whatever was passed in or answered', async () => {
    const byCode = new Map<unknown, unknown>();
    for (const [tool, results] of await everyKindOfResult()) {
      for (const { code, message } of results.filter((r) => r['ok'] === false)) {
        assert.equal(typeof message, 'string', `${tool}: ${String(code)}`);
        assert.ok(!String(message).includes(MARK), `${tool}: ${String(message)}`);
        assert.equal(byCode.get(code) ?? message, message, `${tool}: ${String(code)} has two messages`);
        byCode.set(code, message);
      }
    }
    assert.ok(byCode.size > 0);
  });

  it('wert is not proposed: title, description and note text stand there', async () => {
    const rows = await everyKindOfResult();
    for (const [tool, label] of [
      ['odoo_crm_propose_opportunity', 'Titel'],
      ['odoo_crm_propose_opportunity', 'Beschreibung'],
      ['odoo_crm_propose_note', 'Notiztext'],
    ] as const) {
      assert.ok(rows.get(tool)?.some((r) => r['feld'] === label && String(r['wert']).includes(MARK)), label);
    }
  });

  it('no proposed column is declared as PII by the same tool', () => {
    for (const [name, tool] of harness().tools) {
      const pii = new Set((tool.piiFields ?? []).map((f) => f.path.replace(/^\[\]\./, '')));
      assert.deepEqual((tool.nonPersonalFields ?? []).filter((c) => pii.has(c)), [], name);
    }
  });
});
