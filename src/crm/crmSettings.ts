import type { PluginContext } from '@idaria/plugin-api';

import { readBoolean, readString, type Warn } from '../configValues.js';
import { DEFAULT_ODOO_MAX_BYTES, type OdooConnectionSettings } from '../odooSettings.js';

/**
 * The second, optional Odoo connection the CRM scope runs over (ADR 0421 §6):
 * its own URL, database, login and API key, meant for a technical Odoo user
 * with sales rights only. Without it there are no CRM tools; a write never
 * falls back to the main connection.
 */
export type OdooCrmConnectionSettings = Omit<OdooConnectionSettings, 'insecureTls'>;

export const CRM_SETUP_KEYS = {
  url: 'odoo_crm_url',
  db: 'odoo_crm_db',
  login: 'odoo_crm_login',
  apiKey: 'odoo_crm_api_key',
  writesEnabled: 'odoo_crm_writes_enabled',
  writeHosts: 'odoo_crm_write_hosts',
} as const;

/**
 * Read the CRM connection, or `undefined` when it is not configured. URL,
 * login and API key are all required; a partial setup is reported through
 * `warn` and counts as none, so nothing half-configured can write.
 */
export async function readOdooCrmConnectionSettings(
  ctx: PluginContext,
  maxBytes: number = DEFAULT_ODOO_MAX_BYTES,
  warn: Warn = () => undefined,
): Promise<OdooCrmConnectionSettings | undefined> {
  const url = readString(ctx.config.get<unknown>(CRM_SETUP_KEYS.url), '').trim();
  const login = readString(ctx.config.get<unknown>(CRM_SETUP_KEYS.login), '').trim();
  const apiKey = (await ctx.secrets.get(CRM_SETUP_KEYS.apiKey))?.trim() ?? '';
  const db = readString(ctx.config.get<unknown>(CRM_SETUP_KEYS.db), '').trim() || undefined;
  const present = [url, login, apiKey].filter((v) => v !== '').length;
  if (present === 0) return undefined;
  if (present < 3) {
    warn(
      `[odoo-crm] CRM connection incomplete (${CRM_SETUP_KEYS.url}, ${CRM_SETUP_KEYS.login} and ${CRM_SETUP_KEYS.apiKey} are all required) — no CRM tools`,
    );
    return undefined;
  }
  return { url, db, login, apiKey, maxBytes };
}

/** `odoo_crm_writes_enabled`, read live: default off (ADR 0421 §5). */
export function readCrmWritesEnabled(ctx: PluginContext, warn: Warn = () => undefined): boolean {
  return readBoolean(
    CRM_SETUP_KEYS.writesEnabled,
    ctx.config.get<unknown>(CRM_SETUP_KEYS.writesEnabled),
    false,
    warn,
  );
}
