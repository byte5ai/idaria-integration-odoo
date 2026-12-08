/**
 * The write-target guard of ADR 0421 §7.
 *
 * - `odoo_crm_write_hosts` lists the hosts a write may go to: exact host names
 *   or IP literals, optionally with `:port`, compared case-insensitively, no
 *   wildcards. Empty = no write, whatever `odoo_crm_writes_enabled` says.
 * - Checked before every write call against the CRM connection as it is
 *   configured at that moment (the caller passes live values).
 * - Test mode: every entry is local (`localhost`, `127.0.0.0/8`, `::1`,
 *   `host.docker.internal`, a host name without a dot). In test mode a write
 *   is refused when the CRM host equals the main connection's host, port
 *   ignored; loopback aliases (`localhost`, `127.x`, `::1`,
 *   `host.docker.internal`) count as one host.
 *
 * Pure functions: no config, no network. `crmWriteClient.ts` applies the
 * verdict to every request and refuses redirects.
 */

export interface WriteHostEntry {
  /** Lower-case host name or IP literal, IPv6 without brackets. */
  readonly host: string;
  /** Port when the entry named one. */
  readonly port?: string;
}

export interface ParsedWriteHosts {
  readonly entries: readonly WriteHostEntry[];
  /** Entries that are not a plain host[:port] (scheme, path, wildcard …). */
  readonly invalid: readonly string[];
}

export type CrmWriteGuardCode =
  | 'crm_writes_disabled'
  | 'crm_write_hosts_empty'
  | 'crm_invalid_url'
  | 'crm_host_not_allowed'
  | 'crm_same_host_test_mode'
  /** The CRM URL changed since activation; the connection's key belongs to
   *  the old one. Set by the caller, not by {@link checkWriteTarget}. */
  | 'crm_connection_changed';

export type WriteTargetVerdict =
  | { readonly ok: true; readonly origin: string; readonly host: string; readonly testMode: boolean }
  | { readonly ok: false; readonly code: CrmWriteGuardCode };

export interface WriteTargetInput {
  readonly writesEnabled: boolean;
  /** Raw `odoo_crm_write_hosts` value. */
  readonly writeHosts: unknown;
  /** Live `odoo_crm_url`. */
  readonly crmUrl: string | undefined;
  /** Live `odoo_url` (main connection). */
  readonly mainUrl: string | undefined;
}

const HOST_LABEL = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV6 = /^[0-9a-f:.]+$/;
const PORT = /^\d{1,5}$/;

function isHostName(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  if (IPV4.test(host)) return host.split('.').every((octet) => Number(octet) <= 255);
  return host.split('.').every((label) => HOST_LABEL.test(label));
}

/** One `host`, `host:port`, `[v6]`, `[v6]:port` or bare IPv6 entry. */
export function parseWriteHostEntry(raw: string): WriteHostEntry | undefined {
  const entry = raw.trim().toLowerCase();
  if (entry === '' || /[*/@?#\s]/.test(entry)) return undefined;
  if (entry.startsWith('[')) {
    const match = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/.exec(entry);
    if (!match?.[1] || !match[1].includes(':')) return undefined;
    return match[2] ? { host: match[1], port: match[2] } : { host: match[1] };
  }
  const colons = entry.split(':').length - 1;
  if (colons > 1) return IPV6.test(entry) ? { host: entry } : undefined;
  const [host = '', port] = entry.split(':');
  if (!isHostName(host)) return undefined;
  if (port === undefined) return { host };
  return PORT.test(port) ? { host, port } : undefined;
}

/** Split the setting on commas, whitespace and newlines. */
export function parseWriteHosts(raw: unknown): ParsedWriteHosts {
  const text = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.join(',') : '';
  const entries: WriteHostEntry[] = [];
  const invalid: string[] = [];
  for (const part of text.split(/[\s,;]+/)) {
    if (part.trim() === '') continue;
    const parsed = parseWriteHostEntry(part);
    if (parsed) entries.push(parsed);
    else invalid.push(part);
  }
  return { entries, invalid };
}

/** ADR 0421 §7: what counts as a local (test) host. */
export function isLocalHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === 'localhost' || h === 'host.docker.internal' || h === '::1') return true;
  const v4 = IPV4.exec(h);
  if (v4) return v4[1] === '127';
  return !h.includes('.') && !h.includes(':');
}

/**
 * Names that all reach this machine (or, from a container, its host). In
 * test mode they count as ONE host for the same-host block, so `localhost`
 * and `127.0.0.1` (or `host.docker.internal`) cannot pass for two Odoos.
 */
function isLoopbackAlias(host: string): boolean {
  const h = host.toLowerCase();
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === 'host.docker.internal' ||
    h === '::1' ||
    h === '0:0:0:0:0:0:0:1' ||
    h === '0.0.0.0' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
  );
}

/** Same host for the test-mode block: equal, or both loopback aliases. */
function sameTestHost(a: string, b: string): boolean {
  return a === b || (isLoopbackAlias(a) && isLoopbackAlias(b));
}

/** Host of a URL, lower-case, IPv6 without brackets; `undefined` if unusable. */
function urlParts(raw: string | undefined): { origin: string; host: string; port: string } | undefined {
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  if (url.username !== '' || url.password !== '') return undefined;
  const host = url.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  const port = url.port !== '' ? url.port : url.protocol === 'https:' ? '443' : '80';
  return { origin: url.origin, host, port };
}

/**
 * The verdict for one write call. `ok` carries the origin every request of
 * the call must go to (`crmWriteClient.ts` compares each request against it).
 */
export function checkWriteTarget(input: WriteTargetInput): WriteTargetVerdict {
  if (!input.writesEnabled) return { ok: false, code: 'crm_writes_disabled' };
  const { entries } = parseWriteHosts(input.writeHosts);
  if (entries.length === 0) return { ok: false, code: 'crm_write_hosts_empty' };
  const crm = urlParts(input.crmUrl);
  if (!crm) return { ok: false, code: 'crm_invalid_url' };
  const listed = entries.some(
    (entry) => entry.host === crm.host && (entry.port === undefined || entry.port === crm.port),
  );
  if (!listed) return { ok: false, code: 'crm_host_not_allowed' };
  const testMode = entries.every((entry) => isLocalHost(entry.host));
  if (testMode) {
    const main = urlParts(input.mainUrl);
    // Fail closed: in test mode a main URL that cannot be read could be the
    // productive host, so the comparison is not skipped.
    if (!main || sameTestHost(main.host, crm.host)) return { ok: false, code: 'crm_same_host_test_mode' };
  }
  return { ok: true, origin: crm.origin, host: crm.host, testMode };
}
