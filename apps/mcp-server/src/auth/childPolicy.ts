/**
 * Local policy foundation only: deliberately not imported by production routes.
 * The caller must resolve every record from authenticated server-side authority
 * in a consistent, current snapshot and select the operation itself. These types
 * do not authenticate browser claims, validate verifier receipts, or replace a
 * transactional authorization fence at dispatch/commit/delivery. Never pass an
 * HTTP body, widget state, legacy PIN/profile token, or cached allow decision here.
 */
export type ChildPurpose =
  | 'core_play'
  | 'metadata_history'
  | 'microphone_input'
  | 'speech_playback';
export type ChildAgeBand = '4-6' | '7-9' | '10-12';

export interface AuthorityEpochs {
  readonly account: number;
  readonly coreConsent: number;
  readonly child: number;
  readonly device: number;
  readonly purposes: Readonly<Partial<Record<ChildPurpose, number>>>;
}

interface TimedAuthority {
  readonly state: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly idleExpiresAtMs: number;
  readonly epochs: AuthorityEpochs;
}

export interface EffectiveChildConsent {
  readonly parentId: string;
  readonly childId: string;
  readonly purpose: ChildPurpose;
  readonly state: 'pending' | 'verified' | 'rejected' | 'revoked' | 'expired' | 'renewal_required';
  /** Complete effective notice/purpose/recipient policy binding, resolved upstream. */
  readonly policyVersion: string;
  /** An opaque reference to already-authenticated evidence, never raw documents. */
  readonly receiptId: string;
  readonly effectiveAtMs: number;
  /** Explicit null means no legal/vendor expiry; missing validity fails closed. */
  readonly validUntilMs: number | null;
}

export interface ChildProviderApproval {
  readonly purpose: ChildPurpose;
  readonly state: 'pending' | 'approved' | 'revoked';
  readonly policyVersion: string;
  readonly effectiveAtMs: number;
  readonly validUntilMs: number;
}

export interface ChildPolicyEvidence {
  readonly principal: {
    readonly kind: 'child_device' | 'parent' | 'recovery' | 'legacy' | 'anonymous';
    readonly parentId: string;
    readonly childId: string;
    readonly deviceId: string;
    readonly grantId: string;
    readonly sessionId: string;
  };
  readonly account: { readonly id: string; readonly state: string };
  readonly child: {
    readonly id: string;
    readonly ownerParentId: string;
    readonly state: string;
    readonly ageBand: ChildAgeBand;
  };
  readonly grant: TimedAuthority & {
    readonly id: string;
    readonly parentId: string;
    readonly childId: string;
    readonly deviceId: string;
  };
  readonly session: TimedAuthority & { readonly id: string; readonly grantId: string };
  readonly policy: {
    readonly available: boolean;
    readonly purposeVersions: Readonly<Partial<Record<ChildPurpose, string>>>;
  };
  readonly currentEpochs: AuthorityEpochs;
  readonly consents: Readonly<Partial<Record<ChildPurpose, EffectiveChildConsent>>>;
  /**
   * Resolved for the exact processor/project/endpoint/model/modality/runtime
   * selected for this operation, including approved local processing where
   * applicable. A request storage flag is not approval. No vendor is invoked.
   */
  readonly providerApprovals: Readonly<Partial<Record<ChildPurpose, ChildProviderApproval>>>;
}

export interface ChildPolicyInput {
  /** Server-selected operation. Everything outside the four purposes denies. */
  readonly operation: string;
  /** Injected server clock in epoch milliseconds; never a client timestamp. */
  readonly nowMs: number;
  readonly evidence: ChildPolicyEvidence | null;
}

export type ChildPolicyDenial =
  | 'invalid_evidence' | 'child_principal_required' | 'operation_forbidden'
  | 'policy_unavailable' | 'relation_mismatch' | 'account_inactive'
  | 'child_inactive' | 'grant_inactive' | 'session_inactive'
  | 'consent_required' | 'consent_policy_mismatch' | 'consent_expired'
  | 'grant_expired' | 'session_expired' | 'stale_epoch' | 'provider_unapproved';

export type ChildPolicyDecision =
  | { readonly allowed: false; readonly reason: ChildPolicyDenial }
  | {
      readonly allowed: true;
      /** Internal context only; never serialize to model/tool/analytics payloads. */
      readonly context: {
        readonly parentId: string;
        readonly childId: string;
        readonly deviceId: string;
        readonly grantId: string;
        readonly sessionId: string;
        readonly ageBand: ChildAgeBand;
        readonly purpose: ChildPurpose;
      };
    };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isIdentifier = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.trim() === value;
const isCounter = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isPurpose = (value: unknown): value is ChildPurpose =>
  value === 'core_play' || value === 'metadata_history' ||
  value === 'microphone_input' || value === 'speech_playback';
const deny = (reason: ChildPolicyDenial): ChildPolicyDecision => ({ allowed: false, reason });
const epochKeys = ['account', 'coreConsent', 'child', 'device'] as const;

const validEpochs = (epochs: AuthorityEpochs, purposes: readonly ChildPurpose[]): boolean =>
  isRecord(epochs) && isRecord(epochs.purposes) &&
  epochKeys.every((key) => isCounter(epochs[key])) &&
  purposes.every((purpose) => isCounter(epochs.purposes[purpose]));
const matchingEpochs = (
  snapshot: AuthorityEpochs, current: AuthorityEpochs, purposes: readonly ChildPurpose[],
): boolean =>
  epochKeys.every((key) => snapshot[key] === current[key]) &&
  purposes.every((purpose) => snapshot.purposes[purpose] === current.purposes[purpose]);
const validTimes = (authority: TimedAuthority): boolean =>
  isCounter(authority.issuedAtMs) && isCounter(authority.expiresAtMs) &&
  isCounter(authority.idleExpiresAtMs);
const liveAuthority = (authority: TimedAuthority, nowMs: number): boolean =>
  authority.issuedAtMs <= nowMs && nowMs < authority.expiresAtMs &&
  nowMs < authority.idleExpiresAtMs;

const consentDenial = (
  binding: EffectiveChildConsent | undefined,
  purpose: ChildPurpose, version: string, parentId: string, childId: string, nowMs: number,
): ChildPolicyDenial | null => {
  if (!isRecord(binding) || binding.state !== 'verified' || binding.purpose !== purpose ||
      !isIdentifier(binding.receiptId)) return 'consent_required';
  if (!isIdentifier(binding.parentId) || !isIdentifier(binding.childId) ||
      !isIdentifier(binding.policyVersion) || !isCounter(binding.effectiveAtMs) ||
      (binding.validUntilMs !== null && !isCounter(binding.validUntilMs))) return 'invalid_evidence';
  if (binding.parentId !== parentId || binding.childId !== childId) return 'relation_mismatch';
  if (binding.policyVersion !== version) return 'consent_policy_mismatch';
  if (nowMs < binding.effectiveAtMs ||
      (binding.validUntilMs !== null && nowMs >= binding.validUntilMs)) return 'consent_expired';
  return null;
};

/** Pure, synchronous eligibility check. It never grants, renews, or persists authority. */
export function evaluateChildPolicy(input: ChildPolicyInput): ChildPolicyDecision {
  if (!isRecord(input) || !isCounter(input.nowMs) || !isRecord(input.evidence)) {
    return deny('invalid_evidence');
  }
  const { evidence, nowMs, operation } = input;
  const { principal, account, child, grant, session, policy } = evidence;
  if (![principal, account, child, grant, session, evidence.currentEpochs,
    evidence.consents, evidence.providerApprovals].every(isRecord)) return deny('invalid_evidence');
  if (principal.kind !== 'child_device') return deny('child_principal_required');
  if (!isPurpose(operation)) return deny('operation_forbidden');
  if (!isRecord(policy) || policy.available !== true || !isRecord(policy.purposeVersions)) {
    return deny('policy_unavailable');
  }
  // Optional purpose changes fence that purpose; they never revoke core play alone.
  const purposes: readonly ChildPurpose[] = operation === 'core_play'
    ? ['core_play'] : ['core_play', operation];
  if (!purposes.every((purpose) => isIdentifier(policy.purposeVersions[purpose]))) {
    return deny('policy_unavailable');
  }
  if (![principal.parentId, principal.childId, principal.deviceId, principal.grantId,
    principal.sessionId, account.id, child.id, child.ownerParentId, grant.id,
    grant.parentId, grant.childId, grant.deviceId, session.id, session.grantId].every(isIdentifier) ||
    !['4-6', '7-9', '10-12'].includes(child.ageBand)) return deny('invalid_evidence');
  if (principal.parentId !== account.id || child.ownerParentId !== account.id ||
      grant.parentId !== account.id || principal.childId !== child.id ||
      grant.childId !== child.id || principal.deviceId !== grant.deviceId ||
      principal.grantId !== grant.id || session.grantId !== grant.id ||
      principal.sessionId !== session.id) return deny('relation_mismatch');
  if (account.state !== 'active') return deny('account_inactive');
  if (child.state !== 'active') return deny('child_inactive');
  if (grant.state !== 'active') return deny('grant_inactive');
  if (session.state !== 'active') return deny('session_inactive');
  if (!validTimes(grant) || !validTimes(session) ||
      !validEpochs(evidence.currentEpochs, purposes) ||
      !validEpochs(grant.epochs, purposes) || !validEpochs(session.epochs, purposes)) {
    return deny('invalid_evidence');
  }
  for (const purpose of purposes) {
    const version = policy.purposeVersions[purpose];
    // Already checked above; repeat the guard to retain an explicit narrowed type.
    if (!isIdentifier(version)) return deny('policy_unavailable');
    const reason = consentDenial(
      evidence.consents[purpose], purpose, version, account.id, child.id, nowMs,
    );
    if (reason) return deny(reason);
  }
  if (!liveAuthority(grant, nowMs)) return deny('grant_expired');
  if (!liveAuthority(session, nowMs)) return deny('session_expired');
  if (!matchingEpochs(grant.epochs, evidence.currentEpochs, purposes) ||
      !matchingEpochs(session.epochs, evidence.currentEpochs, purposes)) return deny('stale_epoch');
  for (const purpose of purposes) {
    const approval = evidence.providerApprovals[purpose];
    if (!isRecord(approval) || approval.state !== 'approved' || approval.purpose !== purpose ||
        approval.policyVersion !== policy.purposeVersions[purpose] ||
        !isCounter(approval.effectiveAtMs) || !isCounter(approval.validUntilMs) ||
        nowMs < approval.effectiveAtMs || nowMs >= approval.validUntilMs) {
      return deny('provider_unapproved');
    }
  }
  return {
    allowed: true,
    context: {
      parentId: account.id, childId: child.id, deviceId: grant.deviceId,
      grantId: grant.id, sessionId: session.id, ageBand: child.ageBand, purpose: operation,
    },
  };
}
