/**
 * Odoo answers `fields_get` with an object of field definitions. Fakes that
 * answer every call alike get an empty schema for it here: plain fields, no
 * relations. The scopes refuse a request whose schema they cannot read.
 */
export function schemaAnswer(method: string, value: unknown): unknown {
  if (method !== 'fields_get') return value;
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {};
}
