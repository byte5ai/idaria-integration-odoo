/**
 * @idaria/integration-odoo — public surface.
 *
 * This barrel re-exports the concrete classes + types the middleware kernel
 * currently constructs directly. The plugin's `plugin.ts` entry point (wired
 * in phase-2.2-ii) will eventually own all construction and publish services
 * via ServiceRegistry; until then the kernel in `src/index.ts` imports the
 * classes from here to preserve behaviour during the move.
 */

export { OdooClient, OdooClientError, authRejectionOf } from './odooClient.js';
export {
  odooFetchFromContext,
  withRateLimitRetry,
  isHttpRateLimitError,
  RATE_LIMIT_RETRY_WAITS_MS,
  withMinInterval,
  ENTITY_SYNC_REQUESTS_PER_MINUTE,
} from './odooHttp.js';
export type {
  OdooAuthObserver,
  OdooAuthRejection,
  OdooExecuteRequest,
} from './odooClient.js';

export {
  createAuthStatusReporter,
  verifyOdooConnection,
} from './connectionStatus.js';
export type { OdooProbeClientFactory } from './connectionStatus.js';

export {
  activate,
  verifyConnection,
  ODOO_CLIENT_SERVICE_NAME,
  ODOO_CACHE_SERVICE_NAME,
  ODOO_ENRICH_SERVICE_NAME,
  ODOO_SCHEMA_SERVICE_NAME,
} from './plugin.js';
export type { OdooPluginHandle } from './plugin.js';

export { OdooResponseCache, isCacheable } from './odooResponseCache.js';

export { OdooEntitySync } from './odooEntitySync.js';

export { extractOdooEntityRefs } from './odooEntityExtractor.js';

export {
  executeOdoo,
  scopeForModel,
  scopesForModel,
  ALLOWED_METHODS,
  ALLOWED_MODELS,
  MAIN_CONNECTION_SCOPES,
  RES_USERS_ALLOWED_FIELDS,
  SCOPE_ORDER,
  GENERIC_READ_SCOPES,
  isHrModel,
} from './odooCore.js';
export type { OdooScope } from './odooCore.js';
export {
  HR_MODEL_NOT_AVAILABLE,
  HR_PLUGIN_ID,
  HrModelNotAvailableError,
  ODOO_REQUEST_NOT_ALLOWED,
  OdooRequestNotAllowedError,
  hrPluginOnlyService,
  odooCacheService,
  odooClientService,
  restrictedOdooClient,
} from './hrServiceAccess.js';
export type { RestrictedClientDeps, RestrictedOdooClient } from './hrServiceAccess.js';
export {
  AccountingExclusions,
  EXCLUDING_MODELS,
  FILTER_UNAVAILABLE_TEXT,
  PAYROLL_SETUP_KEYS,
  STRUCTURE_TTL_MS,
  odooMajorVersion,
  parsePayrollSettings,
  payrollSetupNotice,
  HR_RIGHTS_NOTICE,
} from './accountingExclusions.js';
export type { AccountingFilter, DomainTerm, PayrollSettings, PinTerm } from './accountingExclusions.js';

export { boundedResultJson, createOdooExecuteTool, odooPiiFieldsUnder } from './odooToolkit.js';

export {
  buildOdooAgentToolkit,
  ODOO_AGENT_TOOLKIT_SERVICE_NAMES,
} from './agentToolkit.js';
export type { OdooAgentToolkit } from './agentToolkit.js';

// ADR 0421 — CRM scope: the `odoo.agentToolkit.crm@1` contract for the agent
// plugin (`idaria-agent-odoo-crm`) and the guard, for tests and operators.
export { buildOdooCrmToolkit, isSameOdooDatabase } from './crm/crmToolkit.js';
export type { OdooCrmAgentToolkit } from './crm/crmToolkit.js';
export { createCrmWriteTools, CRM_NON_PERSONAL_FIELDS, CRM_TOOL_NAMES } from './crm/crmTools.js';
export type { CrmLiveSettings, CrmToolDeps, CrmWriteConnection, OdooCrmTool } from './crm/crmTools.js';
export { CrmDraftStore, CRM_DRAFT_TTL_MS, CRM_DRAFT_MAX_OPEN } from './crm/crmDrafts.js';
export type { CrmDraft } from './crm/crmDrafts.js';
export { readTurnScope, resolveCrmCall } from './crm/crmCallContext.js';
export type { CrmCall, CrmCallRefusalCode, CrmTurnContextSource, CrmTurnScope } from './crm/crmCallContext.js';
export {
  checkWriteTarget,
  isLocalHost,
  parseWriteHostEntry,
  parseWriteHosts,
} from './crm/crmWriteGuard.js';
export type { CrmWriteGuardCode, WriteTargetVerdict } from './crm/crmWriteGuard.js';
// The write client itself is not exported: only a confirmed draft reaches it.
export { CRM_IDARIA_TAG, CRM_OPPORTUNITY_FIELD_ALLOWLIST, plainTextToHtml } from './crm/crmWriteClient.js';

export { normalizeCrmRecords } from './crm/crmReadResult.js';
export { htmlToPlainText } from './crm/htmlToPlainText.js';
export type { CrmOpportunityValues, CrmWriteErrorCode } from './crm/crmWriteClient.js';
export { CRM_SETUP_KEYS } from './crm/crmSettings.js';

export {
  odooQueryToolSpec,
  odooDescribeToolSpec,
  odooVersionToolSpec,
  createOdooQueryHandler,
  createOdooDescribeHandler,
  createOdooVersionHandler,
  boundedEnvelopeJson,
  ODOO_QUERY_PII_FIELDS,
} from './odooReadTools.js';
export type { OdooReadToolDeps } from './odooReadTools.js';

export {
  createOdooSchemaService,
  parseFieldsGet,
  OdooSchemaError,
  ODOO_EXECUTE_TOOL_NAME,
  ODOO_QUERY_TOOL_NAME,
} from './odooSchema.js';
export type { OdooSchemaField, OdooSchemaModel, OdooSchemaService } from './odooSchema.js';
export type { OdooServerVersion } from './odooClient.js';

export { NorthDataClient, NorthDataClientError } from './northDataClient.js';
export { NorthDataResponseCache } from './northDataResponseCache.js';
export { NorthDataIngest } from './northDataIngest.js';

export {
  OpenRegisterClient,
  OpenRegisterClientError,
} from './openRegisterClient.js';
export { OpenRegisterIngest } from './openRegisterIngest.js';

export type {
  CompanyEnrichmentProvider,
  EnrichCandidate,
  EnrichOutcome,
} from './companyEnrichment.js';

export {
  EnrichCompanyTool,
  ENRICH_COMPANY_TOOL_NAME,
  NORTHDATA_ENRICH_TOOL_NAME,
  enrichCompanyToolSpec,
  northDataEnrichToolSpec,
} from './northDataEnrichTool.js';
