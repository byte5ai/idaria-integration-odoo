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
  };
  const readClient = {
    getDb: async () => 'idaria_crm_test',
    execute: async ({ model, method, positionalArgs }: { model: string; method: string; positionalArgs: unknown[] }) => {
      h.reads.push({ model, method });
      if (model === 'crm.tag') return h.tagExists ? [42] : [];
      if (model === 'res.partner') return (positionalArgs[0] as number[])[0] === 5 ? [{ id: 5, display_name: 'ACME GmbH' }] : [];
      if (model === 'crm.lead' && method === 'read') return (positionalArgs[0] as number[])[0] === 77 ? [{ id: 77, name: 'Workshop', partner_id: [5, 'ACME GmbH'] }] : [];
      if (model === 'crm.lead' && method === 'search_read') return [{ id: 70, name: 'Workshop Q1', partner_id: [5, 'ACME GmbH'], stage_id: [1, 'New'], expected_revenue: 1000 }];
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

async function call(h: Harness, name: string, input: unknown, context: NativeToolCallContext | undefined = PERSON_A) {
  const tool = h.tools.get(name);
  assert.ok(tool, `tool ${name} missing`);
  return JSON.parse(await tool.handle(input, context)) as Record<string, unknown> & { ok: boolean; code?: string };
}

function nextTurn(h: Harness, toolCall: NativeToolCallContext = PERSON_A, turnId = 't2'): void {
  h.turn = { turnId, toolCall };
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
    assert.equal(proposed['nothing_written'], true);
    assert.equal(h.rpc.length, 0, 'propose sends nothing over the write path');
    // Flat: every preview value is a top-level column, duplicates the one record array.
    assert.equal(proposed['odoo_host'], 'host.docker.internal');
    assert.equal(proposed['database'], 'idaria_crm_test');
    assert.equal(proposed['new_name'], 'Workshop Q1');
    assert.deepEqual(proposed['new_partner'], [5, 'ACME GmbH']);
    assert.equal(proposed['new_expected_revenue'], 20000);
    assert.equal(proposed['recorded_for'], 'Anna Beispiel');
    assert.deepEqual(proposed['duplicates'], [
      { duplicate_id: 70, duplicate_name: 'Workshop Q1', duplicate_partner: [5, 'ACME GmbH'], duplicate_stage: [1, 'New'], duplicate_expected_revenue: 1000 },
    ]);
    for (const [key, value] of Object.entries(proposed)) {
      if (key === 'duplicates') continue;
      assert.ok(value === null || typeof value !== 'object' || (Array.isArray(value) && value.length === 2), `column ${key} is nested`);
      if (key !== 'recorded_for') assert.doesNotMatch(JSON.stringify(value), /Anna Beispiel/, `caller name in ${key}`);
    }

    nextTurn(h);
    const written = await call(h, 'odoo_crm_confirm', {});
    assert.equal(written.ok, true, JSON.stringify(written));
    assert.equal(written['record_id'], 101);
    assert.equal(written['record_url'], `${CRM_URL}/web#id=101&model=crm.lead&view_type=form`);
    assert.equal(written['log_note_id'], 9001);
    assert.deepEqual(written['partner'], [5, 'ACME GmbH']);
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
    assert.equal(second['replaced_previous_draft'], true);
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

  it('the preview keeps the caller name out of the text columns', async () => {
    const h = harness();
    const proposed = await call(h, 'odoo_crm_propose_note', { lead_id: 77, text: 'Rückruf' });
    assert.equal(proposed['note_text'], 'Rückruf');
    assert.equal(proposed['note_footer'], '— erfasst für <recorded_for> (idaria)');
    assert.equal(proposed['recorded_for'], 'Anna Beispiel');
    assert.deepEqual(proposed['lead_partner'], [5, 'ACME GmbH']);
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
    const web: NativeToolCallContext = { agentSlug: 'chancenbert', channelType: 'web', callerPrincipalId: 'user:a' };
    h.turn = { turnId: 't1', toolCall: web };
    assert.equal((await call(h, 'odoo_crm_propose_opportunity', { name: 'X' }, web)).ok, true);
    h.turn = { turnId: 't2', toolCall: web };
    assert.equal((await call(h, 'odoo_crm_confirm', {}, web)).ok, true);
    const written = writes(h)[1];
    assert.match(String(written?.kwargs?.['body']), /erfasst für user:a/);
  });

  it('refuses a handed context that differs from the kernel turn scope', async () => {
    const h = harness();
    h.turn = { turnId: 't1', toolCall: PERSON_A };
    assert.equal((await call(h, 'odoo_crm_propose_opportunity', { name: 'X' }, PERSON_B)).code, 'crm_context_mismatch');
  });

  it('uses the kernel scope when the registering plugin hands no context', async () => {
    const h = harness();
    const tool = h.tools.get('odoo_crm_propose_opportunity');
    const res = JSON.parse(await tool!.handle({ name: 'X' })) as { ok: boolean };
    assert.equal(res.ok, true);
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
