/**
 * The draft store of ADR 0421 §2/§3: one open draft per key, 15 minutes,
 * used once, held in this process only (not in memory, graph or log). A
 * draft lost in a restart is an expired draft.
 */

import type { CrmOpportunityValues } from './crmWriteClient.js';

/** ADR 0421 §2: a draft lives 15 minutes. */
export const CRM_DRAFT_TTL_MS = 15 * 60 * 1000;
/** Bound on open drafts; the oldest goes first when it is reached. */
export const CRM_DRAFT_MAX_OPEN = 500;

/** An open opportunity as the CRM read gives it: many2one fields as names (`crm/crmReadResult.ts`). */
export interface CrmDuplicate {
  readonly id: number;
  readonly name: string;
  /** The customer's name, `null` when unset. */
  readonly partner_id: unknown;
  /** The stage's name, `null` when unset. */
  readonly stage_id: unknown;
  readonly expected_revenue: unknown;
}

interface CrmDraftBase {
  /** Turn the draft was proposed in; a confirm in it is refused. */
  readonly turnId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** "recorded for": the channel's display name, else a neutral phrase (`recordedForOf`). */
  readonly recordedFor: string;
  /** Guarded host and database the preview named. */
  readonly target: { readonly host: string; readonly database: string };
}

export interface CrmOpportunityDraft extends CrmDraftBase {
  readonly kind: 'opportunity';
  readonly values: CrmOpportunityValues;
  readonly partnerName?: string;
  /** Text of the log note posted with the created opportunity. */
  readonly logNote: string;
  readonly duplicates: readonly CrmDuplicate[];
}

export interface CrmNoteDraft extends CrmDraftBase {
  readonly kind: 'note';
  readonly leadId: number;
  readonly leadName: string;
  /** The lead's customer name, `null` when unset. */
  readonly leadPartner: unknown;
  /** The note text as proposed (without the "recorded for" line). */
  readonly text: string;
  /** The exact body sent: the note text and the "recorded for" line. */
  readonly body: string;
}

export type CrmDraft = CrmOpportunityDraft | CrmNoteDraft;

export type CrmDraftLookup =
  | { readonly state: 'open'; readonly draft: CrmDraft }
  | { readonly state: 'expired'; readonly draft: CrmDraft }
  | { readonly state: 'missing' };

export class CrmDraftStore {
  private readonly drafts = new Map<string, CrmDraft>();

  constructor(
    private readonly now: () => number = Date.now,
    /** Told about a draft that expired unused (ADR 0421 §6: logged). */
    private readonly onExpired: (draft: CrmDraft) => void = () => undefined,
  ) {}

  /** Store `draft` under `key`, replacing an open one. */
  put(key: string, draft: CrmDraft): { readonly replaced: boolean } {
    this.purgeExpired();
    const previous = this.drafts.get(key);
    const replaced = previous !== undefined && previous.expiresAt > this.now();
    this.drafts.delete(key);
    while (this.drafts.size >= CRM_DRAFT_MAX_OPEN) {
      const oldest = this.drafts.keys().next().value;
      if (oldest === undefined) break;
      this.drafts.delete(oldest);
    }
    this.drafts.set(key, draft);
    return { replaced };
  }

  /** The draft under `key` without taking it. */
  peek(key: string): CrmDraftLookup {
    const draft = this.drafts.get(key);
    if (!draft) return { state: 'missing' };
    return draft.expiresAt > this.now() ? { state: 'open', draft } : { state: 'expired', draft };
  }

  /** Take the draft out: an open or expired one is gone afterwards. */
  take(key: string): CrmDraftLookup {
    const lookup = this.peek(key);
    this.drafts.delete(key);
    return lookup;
  }

  get size(): number {
    return this.drafts.size;
  }

  private purgeExpired(): void {
    const now = this.now();
    for (const [key, draft] of this.drafts) {
      if (draft.expiresAt <= now) {
        this.drafts.delete(key);
        this.onExpired(draft);
      }
    }
  }
}
