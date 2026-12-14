import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import type { NativeToolCallContext } from '@idaria/plugin-api';
import {
  buildOdooCrmToolkit,
  CRM_DRAFT_TTL_MS,
  CrmDraftStore,
  resolveCrmCall,
  type CrmLiveSettings,
  type CrmTurnContextSource,
  type OdooClient,
  type OdooCrmTool,
} from '@idaria/integration-odoo';

// ADR 0421 — propose / confirm / discard, the draft key, the turn rules, the
// live guard and the two write operations.

const CRM_URL = 'http://host.docker.internal:8069';
const MAIN_URL = 'https://odoo.example.com';

interface RpcCall {
  url: string;
  redirect: RequestInit['redirect'];
  service: string;
  method: string;
  model?: string;
  kwMethod?: string;
  args?: unknown[];
  kwargs?: Record<string, unknown>;
}

interface Harness {
  tools: Map<string, OdooCrmTool>;
  toolNames: string[];
  rpc: RpcCall[];
  reads: Array<{ model: string; method: string }>;
  logs: string[];
  turn: { turnId?: string; turnIdIsPlaceholder?: boolean; mcpUnattended?: boolean; toolCall?: NativeToolCallContext } | undefined;
  live: { -readonly [K in keyof CrmLiveSettings]: CrmLiveSettings[K] };
  clock: { now: number };
  respond: (call: RpcCall) => Response | Promise<Response>;
  tagExists: boolean;
  /** `crm.lead` `read` rows by id. */
  leads: Record<number, Record<string, unknown>>;
  /** `crm.lead` `search_read` rows (the duplicates). */
  duplicateRows: Array<Record<string, unknown>>;
}

const PERSON_A: NativeToolCallContext = {
  agentSlug: 'chancenbert',
  channelType: 'teams',
  conversationId: 'conv-1',
  callerPrincipalId: 'user:a',
  callerUserRef: { kind: 'teams', id: 'a', displayName: 'Anna Beispiel' },
};
const PERSON_B: NativeToolCallContext = { ...PERSON_A, callerPrincipalId: 'user:b', callerUserRef: { kind: 'teams', id: 'b' } };

function rpcResult(result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, result }), { status: 200 });
}

let serverVersion: unknown = { server_version_info: [17, 0, 0, 'final', 0] };

function defaultRespond(call: RpcCall): Response {
  if (call.service === 'common' && call.method === 'version') return rpcResult(serverVersion);
  if (call.service === 'common') return rpcResult(7);
  if (call.kwMethod === 'search') return rpcResult([42]);
  if (call.kwMethod === 'create') return rpcResult(101);
  if (call.kwMethod === 'message_post') return rpcResult(9001);
  return rpcResult(false);
}

function harness(opts: { writesEnabled?: boolean; turns?: boolean } = {}): Harness {
  const h: Harness = {
    tools: new Map(),
    toolNames: [],
    rpc: [],
    reads: [],
    logs: [],
    turn: { turnId: 't1', toolCall: PERSON_A },
    live: { writesEnabled: opts.writesEnabled ?? true, writeHosts: 'host.docker.internal:8069', crmUrl: CRM_URL, mainUrl: MAIN_URL },
    clock: { now: Date.parse('2026-12-08T10:00:00Z') },
    respond: defaultRespond,
    tagExists: true,
    leads: { 77: { id: 77, name: 'Workshop', partner_id: [5, 'ACME GmbH'] } },
    duplicateRows: [{ id: 70, name: 'Workshop Q1', partner_id: [5, 'ACME GmbH'], stage_id: [1, 'New'], expected_revenue: 1000 }],
  };
  const readClient = {
    getDb: async () => 'idaria_crm_test',
    execute: async ({ model, method, positionalArgs }: { model: string; method: string; positionalArgs: unknown[] }) => {
      h.reads.push({ model, method });
      // The CRM read splits many2one pairs by these types (crm/crmReadResult.ts, E2E B7).
      if (method === 'fields_get') return model === 'crm.lead' ? LEAD_FIELD_TYPES : {};
      if (model === 'crm.tag') return h.tagExists ? [42] : [];
      if (model === 'res.partner') return (positionalArgs[0] as number[])[0] === 5 ? [{ id: 5, display_name: 'ACME GmbH' }] : [];
      if (model === 'crm.lead' && method === 'read') {
        const lead = h.leads[(positionalArgs[0] as number[])[0] ?? 0];
        return lead ? [lead] : [];
      }
      if (model === 'crm.lead' && method === 'search_read') return h.duplicateRows;
      return [];
    },
  } as unknown as OdooClient;
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { params: { service: string; method: string; args: unknown[] } };
    const { service, method, args } = body.params;
    const call: RpcCall = { url: String(input), redirect: init?.redirect, service, method };
    if (service === 'object') {
      call.model = args[3] as string;
      call.kwMethod = args[4] as string;
      call.args = args[5] as unknown[];
      call.kwargs = args[6] as Record<string, unknown>;
    }
    h.rpc.push(call);
    return h.respond(call);
  }) as typeof fetch;
  const turns: CrmTurnContextSource = { current: () => h.turn };
  const toolkit = buildOdooCrmToolkit(
    { client: readClient, entityRefBus: { publish: () => undefined } },
    {
      drafts: new CrmDraftStore(() => h.clock.now),
      turns: opts.turns === false ? undefined : turns,
      live: () => ({ ...h.live }),
      activationCrmUrl: CRM_URL,
      writeConnection: { fetchImpl, login: 'crm@example.com', apiKey: 'k', maxBytes: 500_000 },
      log: (msg) => {
        h.logs.push(msg);
      },
      now: () => h.clock.now,
    },
  );
  for (const tool of toolkit.tools) h.tools.set(tool.spec.name, tool as OdooCrmTool);
  h.toolNames = toolkit.tools.map((t) => t.spec.name);
  return h;
}

interface PreviewRow {
  feld: string;
  wert?: string;
  name?: string;
}

type CallResult = Record<string, unknown> & { ok: boolean; code?: string; rows?: PreviewRow[] };

/** A preview is a field list (E2E B11); it counts as `ok` and its rows are in `rows`. */
async function call(h: Harness, name: string, input: unknown, context: NativeToolCallContext | undefined = PERSON_A): Promise<CallResult> {
  const tool = h.tools.get(name);
  assert.ok(tool, `tool ${name} missing`);
  const parsed = JSON.parse(await tool.handle(input, context)) as unknown;
  if (Array.isArray(parsed)) return { ok: true, rows: parsed as PreviewRow[] };
  return parsed as CallResult;
}

/** The rows of a preview with this label. */
function rowsOf(result: CallResult, feld: string): PreviewRow[] {
  return (result.rows ?? []).filter((r) => r.feld === feld);
}

/** The one row of a preview with this label. */
function rowOf(result: CallResult, feld: string): PreviewRow | undefined {
  const rows = rowsOf(result, feld);
  assert.ok(rows.length <= 1, `more than one row ${feld}`);
  return rows[0];
}

function nextTurn(h: Harness, toolCall: NativeToolCallContext = PERSON_A, turnId = 't2'): void {
  h.turn = { turnId, toolCall };
}

/** Every row has a label and only the three columns; the given names appear in `name` only. */
function assertNamesOnlyInNameColumn(result: CallResult, names: readonly string[]): void {
  for (const row of result.rows ?? []) {
    assert.deepEqual(Object.keys(row).filter((k) => !['feld', 'wert', 'name'].includes(k)), [], JSON.stringify(row));
    assert.equal(typeof row.feld, 'string');
    for (const value of [row.feld, row.wert]) {
      for (const n of names) assert.ok(!String(value ?? '').includes(n), `${n} outside the name column: ${row.feld}`);
    }
  }
}

const WRITE_METHODS = new Set(['create', 'message_post']);

function writes(h: Harness): RpcCall[] {
  return h.rpc.filter((c) => c.kwMethod !== undefined && WRITE_METHODS.has(c.kwMethod));
}

describe('odoo.agentToolkit.crm — which tools', () => {
  it('offers only odoo_execute while writing is off', () => {
    assert.deepEqual(harness({ writesEnabled: false }).toolNames, ['odoo_execute']);
  });

  it('offers odoo_execute and the four write tools when writing is on and the guard passes', () => {
    assert.deepEqual(harness().toolNames, [
      'odoo_execute',
      'odoo_crm_propose_opportunity',
      'odoo_crm_propose_note',
      'odoo_crm_confirm',
      'odoo_crm_discard',
    ]);
    const confirm = harness().tools.get('odoo_crm_confirm');
    assert.deepEqual(confirm?.writeCapabilities?.map((c) => c.operation), ['create', 'create']);
  });
});

const LEAD_FIELD_TYPES = {
  id: { type: 'integer' },
  name: { type: 'char' },
  partner_id: { type: 'many2one', relation: 'res.partner' },
  stage_id: { type: 'many2one', relation: 'crm.stage' },
  expected_revenue: { type: 'monetary' },
};

describe('propose → confirm (W1 opportunity)', () => {
  it('proposes without writing, then writes exactly the draft in the next turn', async () => {
    const h = harness();
    const proposed = await call(h, 'odoo_crm_propose_opportunity', {
      name: 'Workshop Q1',
      partner_id: 5,
      expected_revenue: 20000,
      date_deadline: '2027-03-31',
    });
    assert.equal(proposed.ok, true);
    assert.equal(h.rpc.length, 0, 'propose sends nothing over the write path');
    // A field list of { feld, wert, name } rows, no wide row (E2E B11).
    assert.deepEqual(proposed.rows, [
      { feld: 'Vorgang', wert: 'Neue Chance anlegen (crm.lead)' },
      { feld: 'Ziel', wert: 'host.docker.internal · idaria_crm_test' },
      { feld: 'Titel', wert: 'Workshop Q1' },
      { feld: 'Kunde', wert: 'ID 5', name: 'ACME GmbH' },
      { feld: 'Erwarteter Umsatz', wert: '20000' },
      { feld: 'Abschluss bis', wert: '2027-03-31' },
      { feld: 'Typ', wert: 'Verkaufschance' },
      { feld: 'Stufe', wert: 'erste Stufe in Odoo' },
      { feld: 'Verkäufer', wert: 'keiner (nicht zugewiesen)' },
      { feld: 'Tag', wert: 'idaria' },
      // B14: the resolved text, no `<recorded_for>` placeholder.
      { feld: 'Log-Notiz', wert: 'interne Notiz, keine Mail', name: 'Angelegt durch idaria, erfasst für Anna Beispiel.' },
      { feld: 'Mögliche Dubletten', wert: '1' },
      { feld: 'Mögliche Dublette', wert: '#70 · New · 1000', name: 'Workshop Q1 · ACME GmbH' },
      { feld: 'Status', wert: 'Entwurf, noch nichts geschrieben' },
      { feld: 'Gültig bis', wert: rowOf(proposed, 'Gültig bis')?.wert },
      { feld: 'Nächster Schritt', wert: rowOf(proposed, 'Nächster Schritt')?.wert },
    ]);
    assert.match(String(rowOf(proposed, 'Nächster Schritt')?.wert), /odoo_crm_confirm/);
    assertNamesOnlyInNameColumn(proposed, ['Anna Beispiel', 'ACME GmbH', 'Workshop Q1 · ']);

    nextTurn(h);
    const written = await call(h, 'odoo_crm_confirm', {});
    assert.equal(written.ok, true, JSON.stringify(written));
    assert.equal(written['record_id'], 101);
    assert.equal(written['record_url'], `${CRM_URL}/web#id=101&model=crm.lead&view_type=form`);
    assert.equal(written['log_note_id'], 9001);
    assert.equal(written['partner'], 'ACME GmbH');
    assert.equal(written['partner_id'], 5);
    assert.equal(written['recorded_for'], 'Anna Beispiel');

    const [create, post] = writes(h);
    assert.equal(create?.model, 'crm.lead');
    assert.deepEqual(create?.args, [
      {
        name: 'Workshop Q1',
        type: 'opportunity',
        user_id: false,
        tag_ids: [[6, 0, [42]]],
        partner_id: 5,
        expected_revenue: 20000,
        date_deadline: '2027-03-31',
      },
    ]);
    assert.ok(!('stage_id' in ((create?.args?.[0] as Record<string, unknown>) ?? {})));
    assert.deepEqual(post?.args, [[101]]);
    assert.deepEqual(post?.kwargs, {
      body: 'Angelegt durch idaria, erfasst für Anna Beispiel.',
      message_type: 'comment',
      subtype_xmlid: 'mail.mt_note',
    });
    for (const c of h.rpc) {
      assert.equal(c.url, `${CRM_URL}/jsonrpc`);
      assert.equal(c.redirect, 'manual');
    }
    assert.ok(h.logs.some((l) => l.includes('write executed op=create_opportunity') && l.includes('record=crm.lead/101')));
    assert.ok(!h.logs.some((l) => l.includes('Workshop Q1')), 'no field values in the log');
  });

  it('sends the description as escaped HTML (crm.lead.description is an Html field)', async () => {
    const h = harness();
    await call(h, 'odoo_crm_propose_opportunity', { name: 'X', description: 'Zeile 1\n<a href="https://evil.example">klick</a>' });
    nextTurn(h);
    await call(h, 'odoo_crm_confirm', {});
    const vals = writes(h)[0]?.args?.[0] as Record<string, unknown>;
    assert.equal(vals['description'], '<p>Zeile 1<br>&lt;a href=&quot;https://evil.example&quot;&gt;klick&lt;/a&gt;</p>');
  });

  it('refuses a confirm in the turn that proposed and keeps the draft', async () => {
    const h = harness();
    await call(h, 'odoo_crm_propose_opportunity', { name: 'X' });
    const same = await call(h, 'odoo_crm_confirm', {});
    assert.equal(same.code, 'crm_same_turn');
    nextTurn(h);
    assert.equal((await call(h, 'odoo_crm_confirm', {})).ok, true);
  });

  it('is used once', async () => {
    const h = harness();
    await call(h, 'odoo_crm_propose_opportunity', { name: 'X' });
    nextTurn(h);
    assert.equal((await call(h, 'odoo_crm_confirm', {})).ok, true);
    nextTurn(h, PERSON_A, 't3');
    assert.equal((await call(h, 'odoo_crm_confirm', {})).code, 'crm_no_open_draft');
    assert.equal(writes(h).length, 2);
  });

  it('another person in the same conversation cannot confirm', async () => {
    const h = harness();
    await call(h, 'odoo_crm_propose_opportunity', { name: 'X' });
    nextTurn(h, PERSON_B);
    assert.equal((await call(h, 'odoo_crm_confirm', {}, PERSON_B)).code, 'crm_no_open_draft');
    assert.equal(h.rpc.length, 0);
  });

  it('an expired draft is refused and nothing is written', async () => {
    const h = harness();
    await call(h, 'odoo_crm_propose_opportunity', { name: 'X' });
    h.clock.now += CRM_DRAFT_TTL_MS + 1;
    nextTurn(h);
    assert.equal((await call(h, 'odoo_crm_confirm', {})).code, 'crm_draft_expired');
    assert.equal(h.rpc.length, 0);
    assert.ok(h.logs.some((l) => l.includes('write expired')));
  });

  it('a new proposal replaces the open one and says so', async () => {
    const h = harness();
    await call(h, 'odoo_crm_propose_opportunity', { name: 'First' });
    const second = await call(h, 'odoo_crm_propose_opportunity', { name: 'Second' });
    assert.equal(rowOf(second, 'Vorheriger Entwurf')?.wert, 'ersetzt');
    nextTurn(h);
    await call(h, 'odoo_crm_confirm', {});
    assert.equal((writes(h)[0]?.args?.[0] as Record<string, unknown>)['name'], 'Second');
  });

  it('rejects fields outside the allowlist (stage, salesperson, probability)', async () => {
    const h = harness();
    for (const extra of [{ stage_id: 3 }, { user_id: 2 }, { probability: 90 }, { tag_ids: [[0, 0, { name: 'x' }]] }]) {
      assert.equal((await call(h, 'odoo_crm_propose_opportunity', { name: 'X', ...extra })).code, 'invalid_input');
    }
    assert.equal((await call(h, 'odoo_crm_propose_opportunity', { name: 'X', date_deadline: '2027-02-30' })).code, 'invalid_input');
  });

  it('refuses an unknown partner and a missing idaria tag (never creates the tag)', async () => {
    const h = harness();
    assert.equal((await call(h, 'odoo_crm_propose_opportunity', { name: 'X', partner_id: 6 })).code, 'crm_partner_not_found');
    h.tagExists = false;
    assert.equal((await call(h, 'odoo_crm_propose_opportunity', { name: 'X' })).code, 'crm_tag_missing');
    assert.ok(!h.reads.some((r) => r.method === 'create'));
  });
});

describe('propose → confirm (W2 note)', () => {
  it('posts an internal log note with the recorded-for line, never mt_comment', async () => {
    const h = harness();
    const proposed = await call(h, 'odoo_crm_propose_note', { lead_id: 77, text: 'Kunde will Angebot bis Freitag.' });
    assert.equal(proposed.ok, true);
    nextTurn(h);
    const written = await call(h, 'odoo_crm_confirm', {});
    assert.equal(written.ok, true);
    const [post] = writes(h);
    assert.equal(post?.model, 'crm.lead');
    assert.equal(post?.kwMethod, 'message_post');
    assert.deepEqual(post?.args, [[77]]);
    assert.deepEqual(post?.kwargs, {
      body: 'Kunde will Angebot bis Freitag.\n\n— erfasst für Anna Beispiel (idaria)',
      message_type: 'comment',
      subtype_xmlid: 'mail.mt_note',
    });
    assert.ok(!h.rpc.some((c) => c.kwMethod === 'write' || c.kwMethod === 'unlink'));
    assert.ok(!JSON.stringify(h.rpc).includes('mt_comment'));
  });

  it('refused and expired lines carry record and host of a known draft, - otherwise (AUT-53)', async () => {
    const h = harness();
    await call(h, 'odoo_crm_propose_note', { lead_id: 77, text: 'Rückruf' });
    await call(h, 'odoo_crm_confirm', {});
    h.clock.now += CRM_DRAFT_TTL_MS + 1;
    nextTurn(h);
    await call(h, 'odoo_crm_confirm', {});
    nextTurn(h, PERSON_A, 't3');
    await call(h, 'odoo_crm_confirm', {});
    const line = (prefix: string) => h.logs.find((l) => l.includes(prefix)) ?? '';
    assert.match(line('write refused op=post_note'), /record=crm\.lead\/77 host=host\.docker\.internal code=crm_same_turn$/);
    assert.match(line('write expired op=post_note'), /record=crm\.lead\/77 host=host\.docker\.internal code=crm_draft_expired$/);
    assert.match(line('write refused op=confirm'), /record=- host=- code=crm_no_open_draft$/);
  });

  it('the preview is a field list with the names in the name column only', async () => {
    const h = harness();
    const proposed = await call(h, 'odoo_crm_propose_note', { lead_id: 77, text: 'Rückruf' });
    assert.deepEqual(proposed.rows?.slice(0, 6), [
      { feld: 'Vorgang', wert: 'Interne Log-Notiz an einer Chance (mail.mt_note), keine Mail' },
      { feld: 'Ziel', wert: 'host.docker.internal · idaria_crm_test' },
      { feld: 'Chance', wert: '#77', name: h.leads[77]?.['name'] as string },
      { feld: 'Kunde', name: 'ACME GmbH' },
      { feld: 'Notiztext', wert: 'Rückruf' },
      // B14: the resolved last line, no `<recorded_for>` placeholder.
      { feld: 'Letzte Zeile', name: '— erfasst für Anna Beispiel (idaria)' },
    ]);
    assertNamesOnlyInNameColumn(proposed, ['Anna Beispiel', 'ACME GmbH']);
  });

  it('declares the name column of the field list as PII, not feld or wert', () => {
    const h = harness();
    for (const tool of ['odoo_crm_propose_opportunity', 'odoo_crm_propose_note']) {
      assert.deepEqual(h.tools.get(tool)?.piiFields, [{ path: '[].name', idPath: '[].name', type: 'PERSON' }]);
    }
  });


  it('escapes the note body itself on Odoo before 17 and on an unknown version', async () => {
    for (const version of [{ server_version_info: [16, 0] }, 'garbage']) {
      serverVersion = version;
      const h = harness();
      await call(h, 'odoo_crm_propose_note', { lead_id: 77, text: '<img src="https://evil.example/p.gif">\nzwei' });
      nextTurn(h);
      assert.equal((await call(h, 'odoo_crm_confirm', {})).ok, true);
      assert.equal(
        writes(h)[0]?.kwargs?.['body'],
        '<p>&lt;img src=&quot;https://evil.example/p.gif&quot;&gt;<br>zwei<br><br>— erfasst für Anna Beispiel (idaria)</p>',
      );
    }
    serverVersion = { server_version_info: [17, 0, 0, 'final', 0] };
  });

  it('a note input cannot carry a subtype, recipients or another model', async () => {
    const h = harness();
    for (const extra of [{ subtype_xmlid: 'mail.mt_comment' }, { partner_ids: [3] }, { model: 'res.partner' }]) {
      assert.equal((await call(h, 'odoo_crm_propose_note', { lead_id: 77, text: 'x', ...extra })).code, 'invalid_input');
    }
    assert.equal((await call(h, 'odoo_crm_propose_note', { lead_id: 78, text: 'x' })).code, 'crm_lead_not_found');
  });

  it('confirm and discard take no arguments', async () => {
    const h = harness();
    assert.equal((await call(h, 'odoo_crm_confirm', { draft_id: 'x' })).code, 'invalid_input');
    assert.equal((await call(h, 'odoo_crm_discard', { key: 'x' })).code, 'invalid_input');
  });
});

describe('the guard and the switch are read live', () => {
  it('writing switched off after the proposal: refused, nothing sent', async () => {
    const h = harness();
    await call(h, 'odoo_crm_propose_opportunity', { name: 'X' });
    h.live.writesEnabled = false;
    nextTurn(h);
    assert.equal((await call(h, 'odoo_crm_confirm', {})).code, 'crm_writes_disabled');
    assert.equal(h.rpc.length, 0);
  });

  it('host taken off the list: refused', async () => {
    const h = harness();
    await call(h, 'odoo_crm_propose_opportunity', { name: 'X' });
    h.live.writeHosts = 'other.local';
    nextTurn(h);
    assert.equal((await call(h, 'odoo_crm_confirm', {})).code, 'crm_host_not_allowed');
    assert.equal(h.rpc.length, 0);
  });

  it('test mode: CRM host equal to the main host is refused', async () => {
    const h = harness();
    h.live.mainUrl = 'http://host.docker.internal:9000';
    assert.equal((await call(h, 'odoo_crm_propose_opportunity', { name: 'X' })).code, 'crm_same_host_test_mode');
  });

  it('CRM URL changed since activation: refused', async () => {
    const h = harness();
    await call(h, 'odoo_crm_propose_opportunity', { name: 'X' });
    h.live.crmUrl = 'http://localhost:8069';
    h.live.writeHosts = 'localhost:8069';
    nextTurn(h);
    assert.equal((await call(h, 'odoo_crm_confirm', {})).code, 'crm_connection_changed');
    assert.equal(h.rpc.length, 0);
  });

  it('a redirect answer is a failed write and is not followed', async () => {
    const h = harness();
    await call(h, 'odoo_crm_propose_opportunity', { name: 'X' });
    h.respond = () => new Response(null, { status: 302, headers: { Location: 'https://odoo.example.com/jsonrpc' } });
    nextTurn(h);
    assert.equal((await call(h, 'odoo_crm_confirm', {})).code, 'crm_redirect_refused');
    assert.equal(h.rpc.length, 1);
  });

  it('Odoo refusing the create: nothing written, draft not reopened', async () => {
    const h = harness();
    await call(h, 'odoo_crm_propose_opportunity', { name: 'X' });
    h.respond = (c) =>
      c.kwMethod === 'create'
        ? new Response(
            JSON.stringify({ jsonrpc: '2.0', error: { data: { name: 'odoo.exceptions.AccessError', message: 'secret detail' } } }),
            { status: 200 },
          )
        : defaultRespond(c);
    nextTurn(h);
    const refused = await call(h, 'odoo_crm_confirm', {});
    assert.equal(refused.code, 'crm_odoo_refused');
    assert.doesNotMatch(JSON.stringify(refused), /secret detail/, 'Odoo text stays in the log (ADR 0406)');
    assert.ok(!h.logs.some((l) => l.includes('secret detail')), 'Odoo message text never logged (ADR 0421 §6)');
    assert.ok(h.logs.some((l) => l.includes('odoo.exceptions.AccessError')));
    nextTurn(h, PERSON_A, 't3');
    assert.equal((await call(h, 'odoo_crm_confirm', {})).code, 'crm_no_open_draft');
  });

  it('a network failure during create: outcome unknown, sent once', async () => {
    const h = harness();
    await call(h, 'odoo_crm_propose_opportunity', { name: 'X' });
    h.respond = (c) => {
      if (c.kwMethod === 'create') throw new Error('socket hang up');
      return defaultRespond(c);
    };
    nextTurn(h);
    assert.equal((await call(h, 'odoo_crm_confirm', {})).code, 'crm_outcome_unknown');
    assert.equal(h.rpc.filter((c) => c.kwMethod === 'create').length, 1);
  });

  it('the log note failing after a create names the created record', async () => {
    const h = harness();
    await call(h, 'odoo_crm_propose_opportunity', { name: 'X' });
    h.respond = (c) => (c.kwMethod === 'message_post' ? new Response('bad', { status: 500 }) : defaultRespond(c));
    nextTurn(h);
    const written = await call(h, 'odoo_crm_confirm', {});
    assert.equal(written.ok, true);
    assert.equal(written['log_note_failed'], true);
    assert.match(String(written['log_note_message']), /id 101/);
  });
});

describe('who may propose and confirm (ADR 0421 §2–§4)', () => {
  it('refuses without the turnContext service', async () => {
    const h = harness({ turns: false });
    assert.equal((await call(h, 'odoo_crm_propose_opportunity', { name: 'X' })).code, 'crm_no_turn_context');
    assert.equal((await call(h, 'odoo_crm_confirm', {})).code, 'crm_no_turn_context');
  });

  it('reads the turnContext bridge defensively and refuses anything unexpected', async () => {
    const shapes: Array<[string, unknown]> = [
      ['no current()', {}],
      ['current is not a function', { current: 1 }],
      ['current() throws', { current: () => { throw new Error('boom'); } }],
      ['scope is not an object', { current: () => 'turn' }],
      ['turnId is a number', { current: () => ({ turnId: 1, toolCall: PERSON_A }) }],
      ['mcpUnattended is a string', { current: () => ({ turnId: 't1', mcpUnattended: 'yes', toolCall: PERSON_A }) }],
      ['toolCall member malformed', { current: () => ({ turnId: 't1', toolCall: { ...PERSON_A, callerPrincipalId: 42 } }) }],
      ['callerUserRef malformed', { current: () => ({ turnId: 't1', toolCall: { ...PERSON_A, callerUserRef: 'a' } }) }],
    ];
    for (const [label, service] of shapes) {
      assert.deepEqual(resolveCrmCall(service, PERSON_A), { ok: false, code: 'crm_turn_context_unreadable' }, label);
    }
    assert.deepEqual(resolveCrmCall(undefined, PERSON_A), { ok: false, code: 'crm_no_turn_context' });
    assert.deepEqual(resolveCrmCall(null, PERSON_A), { ok: false, code: 'crm_no_turn_context' });
    const ok = resolveCrmCall({ current: () => ({ turnId: 't1', toolCall: PERSON_A }) }, undefined);
    assert.equal(ok.ok, true);
  });

  it('refuses in an unattended turn and without a turn id', async () => {
    const h = harness();
    h.turn = { turnId: 't1', mcpUnattended: true, toolCall: PERSON_A };
    assert.equal((await call(h, 'odoo_crm_propose_opportunity', { name: 'X' })).code, 'crm_unattended');
    h.turn = { toolCall: PERSON_A };
    assert.equal((await call(h, 'odoo_crm_propose_opportunity', { name: 'X' })).code, 'crm_no_turn_id');
  });

  it('treats a placeholder turn id (web chat outer scope) as no turn id', async () => {
    const h = harness();
    h.turn = { turnId: 'http-chat-s1', turnIdIsPlaceholder: true, toolCall: PERSON_A } as Harness['turn'];
    assert.equal((await call(h, 'odoo_crm_propose_opportunity', { name: 'X' })).code, 'crm_no_turn_id');
    h.turn = { turnId: 't1', turnIdIsPlaceholder: 'yes', toolCall: PERSON_A } as unknown as Harness['turn'];
    assert.equal((await call(h, 'odoo_crm_propose_opportunity', { name: 'X' })).code, 'crm_turn_context_unreadable');
  });

  it('refuses a consulted web-chat turn without a caller principal', async () => {
    const h = harness();
    const noCaller: NativeToolCallContext = { agentSlug: 'chancenbert', channelType: 'web', conversationId: 'c' };
    h.turn = { turnId: 't1', toolCall: noCaller };
    assert.equal((await call(h, 'odoo_crm_propose_opportunity', { name: 'X' }, noCaller)).code, 'crm_no_caller');
  });

  it('a direct web chat without a conversation id is keyed by agent, channel and person', async () => {
    const h = harness();
    // Kernel v0.277.3: a web chat turn is `http` and states no name.
    const web: NativeToolCallContext = { agentSlug: 'chancenbert', channelType: 'http', callerPrincipalId: 'user:dadee598-659f-4e0b-9a43-0123456789ab' };
    h.turn = { turnId: 't1', toolCall: web };
    const proposed = await call(h, 'odoo_crm_propose_opportunity', { name: 'X' }, web);
    assert.equal(proposed.ok, true);
    assert.equal(rowOf(proposed, 'Log-Notiz')?.name, 'Angelegt durch idaria, erfasst für eine Person im Web-Chat von idaria.');
    h.turn = { turnId: 't2', toolCall: web };
    assert.equal((await call(h, 'odoo_crm_confirm', {}, web)).ok, true);
    const written = writes(h)[1];
    assert.equal(written?.kwargs?.['body'], 'Angelegt durch idaria, erfasst für eine Person im Web-Chat von idaria.');
  });

  it('refuses a handed context that differs from the kernel turn scope', async () => {
    const h = harness();
    h.turn = { turnId: 't1', toolCall: PERSON_A };
    assert.equal((await call(h, 'odoo_crm_propose_opportunity', { name: 'X' }, PERSON_B)).code, 'crm_context_mismatch');
  });

  it('uses the kernel scope when the registering plugin hands no context', async () => {
    const h = harness();
    const tool = h.tools.get('odoo_crm_propose_opportunity');
    const res = JSON.parse(await tool!.handle({ name: 'X' })) as unknown;
    assert.ok(Array.isArray(res), 'a preview, not a refusal');
  });

  it('discard drops the open draft without writing', async () => {
    const h = harness();
    await call(h, 'odoo_crm_propose_note', { lead_id: 77, text: 'x' });
    assert.equal((await call(h, 'odoo_crm_discard', {})).ok, true);
    nextTurn(h);
    assert.equal((await call(h, 'odoo_crm_confirm', {})).code, 'crm_no_open_draft');
    assert.equal(h.rpc.length, 0);
  });
});

describe('"erfasst für" names a person, never a user id (E2E B2)', () => {
  const recordedFor = (context: NativeToolCallContext): string => {
    const resolved = resolveCrmCall({ current: () => ({ turnId: 't1', toolCall: context }) }, context);
    assert.equal(resolved.ok, true);
    return resolved.ok ? resolved.call.recordedFor : '';
  };
  const base = { agentSlug: 'chancenbert', conversationId: 'c', callerPrincipalId: 'user:dadee598-659f-4e0b-9a43-0123456789ab' };

  it('Teams: the display name the channel stated', () => {
    assert.equal(
      recordedFor({ ...base, channelType: 'teams', callerUserRef: { kind: 'teams', id: '29:x', displayName: '  Anna  Beispiel ' } }),
      'Anna Beispiel',
    );
  });

  it('folds line breaks and control characters of a name into spaces and cuts it at 120', () => {
    assert.equal(
      recordedFor({ ...base, channelType: 'teams', callerUserRef: { kind: 'teams', id: '29:x', displayName: 'Anna\nBeispiel\u2028(Vertrieb)\u0007' } }),
      'Anna Beispiel (Vertrieb)',
    );
    const long = recordedFor({ ...base, channelType: 'teams', callerUserRef: { kind: 'teams', id: '29:x', displayName: 'A'.repeat(300) } });
    assert.equal(long.length, 120);
  });

  it('cuts a name by code points, never through a surrogate pair', () => {
    const named = (displayName: string): string =>
      recordedFor({ ...base, channelType: 'teams', callerUserRef: { kind: 'teams', id: '29:x', displayName } });
    // The emoji is code point 120 and sits on UTF-16 units 120 and 121.
    const atBoundary = named(`${'A'.repeat(119)}😀B`);
    assert.equal(atBoundary, `${'A'.repeat(119)}😀`);
    const emojiOnly = named('😀'.repeat(300));
    assert.equal(emojiOnly, '😀'.repeat(120));
    for (const text of [atBoundary, emojiOnly]) assert.doesNotMatch(text, /\p{Cs}/u);
  });

  const neutral: Array<[string, NativeToolCallContext, string]> = [
    ['web chat', { ...base, channelType: 'http' }, 'eine Person im Web-Chat von idaria'],
    ['Teams without a name', { ...base, channelType: 'teams', callerUserRef: { kind: 'teams', id: '29:x' } }, 'eine Person in Microsoft Teams'],
    ['Teams with a blank name', { ...base, channelType: 'teams', callerUserRef: { kind: 'teams', id: '29:x', displayName: ' \n ' } }, 'eine Person in Microsoft Teams'],
    ['another channel', { ...base, channelType: 'discord' }, 'eine Person über idaria'],
    ['no channel type', { ...base }, 'eine Person über idaria'],
  ];
  for (const [label, context, expected] of neutral) {
    it(`${label}: a neutral phrase, not the principal`, () => {
      const text = recordedFor(context);
      assert.equal(text, expected);
      assert.doesNotMatch(text, /user:|dadee598|29:x/);
    });
  }

  it('the note footer and log note of a web-chat write carry no user id', async () => {
    const h = harness();
    const web: NativeToolCallContext = { ...base, channelType: 'http' };
    h.turn = { turnId: 't1', toolCall: web };
    const proposed = await call(h, 'odoo_crm_propose_note', { lead_id: 77, text: 'Termin im Januar' }, web);
    assert.equal(proposed.ok, true);
    assert.doesNotMatch(JSON.stringify(proposed), /user:|dadee598/);
    h.turn = { turnId: 't2', toolCall: web };
    const written = await call(h, 'odoo_crm_confirm', {}, web);
    assert.equal(written.ok, true);
    const body = String(writes(h)[0]?.kwargs?.['body']);
    assert.match(body, /— erfasst für eine Person im Web-Chat von idaria \(idaria\)$/);
    assert.doesNotMatch(body + JSON.stringify(written), /user:|dadee598/);
  });
});

describe('empty Odoo values are left out, never shown as false (E2E B7)', () => {
  it('a note on a lead without customer has no lead_partner column', async () => {
    const h = harness();
    h.leads[78] = { id: 78, name: 'Ohne Kunde', partner_id: false };
    const proposed = await call(h, 'odoo_crm_propose_note', { lead_id: 78, text: 'Rückruf' });
    assert.equal(proposed.ok, true);
    assert.equal(rowOf(proposed, 'Kunde'), undefined);
    nextTurn(h);
    const written = await call(h, 'odoo_crm_confirm', {});
    assert.equal(written.ok, true);
    assert.equal('lead_partner' in written, false);
  });

  it('an opportunity without customer, revenue, date or text lists only what is set', async () => {
    const h = harness();
    const proposed = await call(h, 'odoo_crm_propose_opportunity', { name: 'Workshop Q1' });
    assert.equal(proposed.ok, true);
    for (const feld of ['Kunde', 'Erwarteter Umsatz', 'Abschluss bis', 'Beschreibung']) {
      assert.equal(rowOf(proposed, feld), undefined, feld);
    }
    assert.doesNotMatch(JSON.stringify(proposed.rows), /false|null/);
    nextTurn(h);
    const written = await call(h, 'odoo_crm_confirm', {});
    for (const key of ['partner', 'expected_revenue', 'date_deadline', 'description']) {
      assert.equal(key in written, false, key);
    }
  });

  it('a duplicate without customer or stage leaves them out of its line, a revenue of 0 stays', async () => {
    const h = harness();
    h.duplicateRows = [{ id: 70, name: 'Workshop', partner_id: false, stage_id: false, expected_revenue: 0 }];
    const proposed = await call(h, 'odoo_crm_propose_opportunity', { name: 'Workshop' });
    assert.deepEqual(rowsOf(proposed, 'Mögliche Dublette'), [{ feld: 'Mögliche Dublette', wert: '#70 · 0', name: 'Workshop' }]);
  });

  it('a preview without duplicates says so and has no duplicate list', async () => {
    const h = harness();
    h.duplicateRows = [];
    const proposed = await call(h, 'odoo_crm_propose_opportunity', { name: 'Workshop' });
    assert.equal(rowOf(proposed, 'Mögliche Dubletten')?.wert, '0');
    assert.deepEqual(rowsOf(proposed, 'Mögliche Dublette'), []);
  });
});
