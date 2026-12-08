/**
 * An accounting filter that leaves nothing out, for tests of everything but
 * the filter itself. Without a filter the accounting scope refuses reads of
 * the models it narrows (fail closed).
 */
import type { AccountingFilter } from '@idaria/integration-odoo';

export const NO_ACCOUNTING_FILTER: AccountingFilter = { pinsFor: async () => [] };
