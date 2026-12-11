import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';

// integration-odoo#16 / ADR 0395: the plugin declares its ctx.http budget,
// names each host once and points private-CA administrators to the per-plugin
// TLS trust grant instead of NODE_EXTRA_CA_CERTS.
describe('manifest network block', () => {
  const manifest = readFileSync(new URL('../manifest.yaml', import.meta.url), 'utf8');
  const network = /\n  network:\n([\s\S]*?)\n  filesystem:/.exec(manifest)?.[1] ?? '';

  /** The setup-field default a `$config.<key>` entry resolves to. */
  const defaultOf = (key: string): string | undefined =>
    new RegExp(`- key: "${key}"\\n(?:(?!\\s*- key:).*\\n)*?\\s+default: "([^"]+)"`).exec(manifest)?.[1];

  const outbound = [...network.matchAll(/^\s+- "([^"]+)"/gm)].map((m) => m[1] ?? '');

  it('declares a rate limit the kernel accepts without capping', () => {
    const raw = /^\s+rate_limit_per_minute: (\d+)\s*$/m.exec(network)?.[1];
    assert.ok(raw, 'permissions.network.rate_limit_per_minute is missing');
    const limit = Number(raw);
    assert.ok(Number.isInteger(limit) && limit > 60 && limit <= 600, `unexpected budget ${String(limit)}`);
  });

  it('names each outbound host once, $config defaults included', () => {
    const hosts = outbound.map((entry) => {
      if (!entry.startsWith('$config.')) return entry;
      const fallback = defaultOf(entry.slice('$config.'.length));
      return fallback === undefined ? entry : new URL(fallback).hostname;
    });
    assert.deepEqual(hosts, [...new Set(hosts)]);
    assert.deepEqual(outbound, [
      '$config.odoo_url',
      '$config.openregister_base_url',
      '$config.northdata_base_url',
      '$config.odoo_crm_url',
    ]);
  });

  it('odoo_insecure_tls help names the TLS trust grant, not NODE_EXTRA_CA_CERTS', () => {
    const help = /- key: "odoo_insecure_tls"[\s\S]*?help: "([^"]+)"/.exec(manifest)?.[1] ?? '';
    assert.match(help, /TLS-Vertrauen/);
    assert.match(help, /nicht mehr nötig/);
    assert.doesNotMatch(help, /NODE_EXTRA_CA_CERTS per|auf dem Host per NODE_EXTRA_CA_CERTS/);
  });
});
