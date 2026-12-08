import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { checkWriteTarget, isLocalHost, parseWriteHosts } from '@idaria/integration-odoo';

// ADR 0421 §7 — the write-target guard.

const PROD = 'https://odoo.example.com';
const LOCAL = 'http://host.docker.internal:8069';

describe('write hosts setting', () => {
  it('parses host, host:port, IPv4, IPv6 and lists separated by comma or whitespace', () => {
    const { entries, invalid } = parseWriteHosts('odoo.example.com, host.docker.internal:8069\n127.0.0.1 [::1]:8069 ::1');
    assert.deepEqual(entries, [
      { host: 'odoo.example.com' },
      { host: 'host.docker.internal', port: '8069' },
      { host: '127.0.0.1' },
      { host: '::1', port: '8069' },
      { host: '::1' },
    ]);
    assert.deepEqual(invalid, []);
  });

  it('ignores wildcards, schemes, paths and credentials', () => {
    const { entries, invalid } = parseWriteHosts('*.example.com,https://odoo.example.com,odoo.example.com/web,user@odoo.example.com,ODOO.Example.com');
    assert.deepEqual(entries, [{ host: 'odoo.example.com' }]);
    assert.equal(invalid.length, 4);
  });

  it('knows the local hosts of ADR 0421', () => {
    for (const host of ['localhost', '127.0.0.1', '127.8.9.10', '::1', 'host.docker.internal', 'odoo']) {
      assert.equal(isLocalHost(host), true, host);
    }
    for (const host of ['odoo.example.com', '10.0.0.5', '128.0.0.1', 'gateway.docker.internal.example']) {
      assert.equal(isLocalHost(host), false, host);
    }
  });
});

describe('checkWriteTarget', () => {
  const base = { writesEnabled: true, writeHosts: 'host.docker.internal:8069', crmUrl: LOCAL, mainUrl: PROD };

  it('allows a listed local CRM host while the main connection reads production', () => {
    const verdict = checkWriteTarget(base);
    assert.deepEqual(verdict, { ok: true, origin: 'http://host.docker.internal:8069', host: 'host.docker.internal', testMode: true });
  });

  it('refuses when writing is switched off', () => {
    assert.deepEqual(checkWriteTarget({ ...base, writesEnabled: false }), { ok: false, code: 'crm_writes_disabled' });
  });

  it('refuses with an empty or unset list, whatever the switch says', () => {
    for (const writeHosts of ['', '  ', undefined, null, '*.example.com']) {
      assert.deepEqual(checkWriteTarget({ ...base, writeHosts }), { ok: false, code: 'crm_write_hosts_empty' });
    }
  });

  it('refuses a CRM host that is not listed, also on another port', () => {
    assert.deepEqual(checkWriteTarget({ ...base, crmUrl: PROD }), { ok: false, code: 'crm_host_not_allowed' });
    assert.deepEqual(checkWriteTarget({ ...base, crmUrl: 'http://host.docker.internal:9999' }), {
      ok: false,
      code: 'crm_host_not_allowed',
    });
  });

  it('test mode: refuses when the CRM host is the main host, port ignored', () => {
    const verdict = checkWriteTarget({
      ...base,
      writeHosts: 'localhost:8069',
      crmUrl: 'http://localhost:8069',
      mainUrl: 'http://localhost:9000',
    });
    assert.deepEqual(verdict, { ok: false, code: 'crm_same_host_test_mode' });
  });

  it('test mode: loopback aliases count as the same host', () => {
    const pairs: Array<[string, string, string]> = [
      ['localhost:8069', 'http://localhost:8069', 'http://127.0.0.1:8069'],
      ['127.0.0.1:8069', 'http://127.0.0.1:8069', 'http://localhost'],
      ['[::1]:8069', 'http://[::1]:8069', 'http://127.0.0.2:9000'],
      ['host.docker.internal:8069', 'http://host.docker.internal:8069', 'http://localhost:8069'],
    ];
    for (const [writeHosts, crmUrl, mainUrl] of pairs) {
      assert.deepEqual(checkWriteTarget({ writesEnabled: true, writeHosts, crmUrl, mainUrl }), {
        ok: false,
        code: 'crm_same_host_test_mode',
      }, `${crmUrl} vs ${mainUrl}`);
    }
  });

  it('test mode: refuses when the main URL cannot be read (fail closed)', () => {
    assert.deepEqual(checkWriteTarget({ ...base, mainUrl: undefined }), { ok: false, code: 'crm_same_host_test_mode' });
  });

  it('production is a deliberate entry: same host as main is allowed then', () => {
    const verdict = checkWriteTarget({ writesEnabled: true, writeHosts: 'odoo.example.com', crmUrl: PROD, mainUrl: PROD });
    assert.equal(verdict.ok, true);
    if (verdict.ok) assert.equal(verdict.testMode, false);
  });

  it('refuses a CRM URL that is not http(s) or carries credentials', () => {
    for (const crmUrl of ['ftp://host.docker.internal:8069', 'not a url', 'http://u:p@host.docker.internal:8069', undefined]) {
      assert.deepEqual(checkWriteTarget({ ...base, crmUrl }), { ok: false, code: 'crm_invalid_url' });
    }
  });

  it('matches host names case-insensitively and IPv6 literals', () => {
    assert.equal(checkWriteTarget({ ...base, crmUrl: 'http://HOST.docker.internal:8069' }).ok, true);
    assert.equal(
      checkWriteTarget({ writesEnabled: true, writeHosts: '[::1]:8069', crmUrl: 'http://[::1]:8069', mainUrl: PROD }).ok,
      true,
    );
  });
});
