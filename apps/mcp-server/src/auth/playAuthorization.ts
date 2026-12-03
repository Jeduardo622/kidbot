import type { PoolClient } from 'pg';
import {
  evaluateChildPolicy,
  type ChildPurpose,
  type ChildProviderApproval,
  type EffectiveChildConsent,
} from './childPolicy.js';
import type { ProcessorTarget } from './controlWork.js';
import { ControlError } from './controlHttp.js';

export type PlayStage =
  | 'execute'
  | 'moderate-text'
  | 'generate-text'
  | 'generate-image'
  | 'moderate-image'
  | 'asset'
  | 'history';
export type PlayTargets = Readonly<Record<PlayStage, ProcessorTarget>>;
export type PlayScope = { parentId: string; childId: string; grantId: string; sessionId: string };
const stages: PlayStage[] = [
  'execute',
  'moderate-text',
  'generate-text',
  'generate-image',
  'moderate-image',
  'asset',
  'history',
];
export function syntheticPlayTargets(): PlayTargets {
  if (process.env.NODE_ENV !== 'test' || process.env.RAILWAY_ENVIRONMENT_ID || process.env.RAILWAY_SERVICE_ID)
    throw new Error('Synthetic play requires an owned test runtime');
  return Object.fromEntries(
    stages.map((stage) => [
      stage,
      {
        processor: 'synthetic',
        project: 'owned-synthetic',
        endpoint: stage,
        model: 'local-v1',
        modality: stage.includes('image') || stage === 'asset' ? 'image' : 'text',
      },
    ]),
  ) as PlayTargets;
}
const forbidden = () => new ControlError(403, 'access_revoked');
export const missingApproval = () => new ControlError(503, 'provider_not_approved');
const columns = (s: PlayScope) => [s.parentId, s.childId, s.grantId, s.sessionId];

/** Lock the account, publication, originating grant/session and exact processor
 * approval prior to sampling server time. The evidence never leaves the BFF.
 */
export async function authorizePlay(
  client: PoolClient,
  scope: PlayScope,
  targets: PlayTargets,
  stage: PlayStage,
  clock: () => number,
) {
  await client.query('SELECT id FROM kidbot.parent_account WHERE id=$1 FOR UPDATE', [scope.parentId]);
  const {
    rows: [r],
  } = await client.query(
    `SELECT p.id parent_id,p.state parent_state,p.security_epoch account_epoch,
    c.id child_id,c.parent_id owner_id,c.state child_state,c.security_epoch child_epoch,c.age_band,
    g.id grant_id,g.device_id,g.parent_id grant_owner,g.child_id grant_child,g.state grant_state,
    g.issued_at_ms g_start,g.expires_at_ms g_end,g.inactivity_expires_at_ms g_idle,g.account_epoch g_account,
    g.child_epoch g_child,g.core_consent_epoch g_core,g.security_epoch g_epoch,
    s.id session_id,s.grant_id session_grant,s.state session_state,s.issued_at_ms s_start,s.expires_at_ms s_end,
    s.account_epoch s_account,s.child_epoch s_child,s.core_consent_epoch s_core,s.grant_epoch s_grant,
    n.notice_id,v.policy_version FROM kidbot.parent_account p
    JOIN kidbot.current_notice n ON n.jurisdiction=p.jurisdiction
    JOIN kidbot.notice_version v ON v.id=n.notice_id
    JOIN kidbot.child_profile c ON c.parent_id=p.id AND c.id=$2
    JOIN kidbot.device_grant g ON g.parent_id=p.id AND g.child_id=c.id AND g.id=$3
    JOIN kidbot.play_session s ON s.parent_id=p.id AND s.child_id=c.id AND s.grant_id=g.id AND s.id=$4
    WHERE p.id=$1 FOR SHARE OF c,g,s,n`,
    columns(scope),
  );
  if (!r) throw forbidden();
  const {
    rows: [retention],
  } = await client.query('SELECT * FROM kidbot.retention_policy WHERE notice_id=$1 FOR SHARE', [r.notice_id]);
  const approvals: Partial<Record<ChildPurpose, ChildProviderApproval>> = {};
  const operation = stage === 'history' ? 'metadata_history' : 'core_play';
  let approvalId = '';
  const required: [ChildPurpose, ProcessorTarget][] = [
    ['core_play', stage === 'history' ? targets.execute : targets[stage]],
  ];
  if (operation === 'metadata_history') required.push(['metadata_history', targets.history]);
  for (const [purpose, t] of required) {
    const {
      rows: [a],
    } = await client.query(
      `SELECT id,effective_at_ms,expires_at_ms FROM kidbot.processor_approval
      WHERE notice_id=$1 AND purpose=$2 AND processor=$3 AND project=$4 AND endpoint=$5 AND model=$6
        AND modality=$7 AND revoked_at_ms IS NULL FOR SHARE`,
      [r.notice_id, purpose, t.processor, t.project, t.endpoint, t.model, t.modality],
    );
    if (!a) throw missingApproval();
    if (purpose === operation) approvalId = a.id;
    approvals[purpose] = {
      purpose,
      state: 'approved',
      policyVersion: r.policy_version,
      effectiveAtMs: Number(a.effective_at_ms),
      validUntilMs: Number(a.expires_at_ms),
    };
  }
  const now = clock();
  if (!retention || Number(retention.valid_from_ms) > now || now >= Number(retention.valid_until_ms))
    throw missingApproval();
  const consents: Partial<Record<ChildPurpose, EffectiveChildConsent>> = {};
  const currentPurposes: Partial<Record<ChildPurpose, number>> = {};
  const versions: Partial<Record<ChildPurpose, string>> = {};
  for (const [purpose] of required) {
    const {
      rows: [binding],
    } = await client.query('SELECT * FROM kidbot.effective_child_consent($1,$2,$3,$4)', [
      scope.parentId,
      scope.childId,
      purpose,
      now,
    ]);
    if (!binding) throw forbidden();
    consents[purpose] = {
      parentId: r.parent_id,
      childId: r.child_id,
      purpose,
      state: 'verified',
      policyVersion: binding.policy_version,
      receiptId: binding.receipt_id,
      effectiveAtMs: Number(binding.effective_at_ms),
      validUntilMs: binding.valid_until_ms === null ? null : Number(binding.valid_until_ms),
    };
    currentPurposes[purpose] = Number(binding.security_epoch);
    versions[purpose] = r.policy_version;
  }
  const epoch = (account: unknown, child: unknown, device: unknown, core: unknown, optional?: number) => ({
    account: Number(account),
    child: Number(child),
    device: Number(device),
    coreConsent: Number(core),
    purposes: { core_play: Number(core), ...(optional === undefined ? {} : { metadata_history: optional }) },
  });
  const optional =
    operation === 'metadata_history'
      ? (
          await client.query(
            "SELECT security_epoch FROM kidbot.play_purpose_snapshot WHERE session_id=$1 AND purpose='metadata_history'",
            [scope.sessionId],
          )
        ).rows[0]
      : undefined;
  const current = epoch(
    r.account_epoch,
    r.child_epoch,
    r.g_epoch,
    currentPurposes.core_play,
    currentPurposes.metadata_history,
  );
  const decision = evaluateChildPolicy({
    operation,
    nowMs: now,
    evidence: {
      principal: { kind: 'child_device', ...scope, deviceId: r.device_id },
      account: { id: r.parent_id, state: r.parent_state },
      child: { id: r.child_id, ownerParentId: r.owner_id, ageBand: r.age_band, state: r.child_state },
      grant: {
        id: r.grant_id,
        deviceId: r.device_id,
        parentId: r.grant_owner,
        childId: r.grant_child,
        state: r.grant_state,
        issuedAtMs: Number(r.g_start),
        expiresAtMs: Number(r.g_end),
        idleExpiresAtMs: Number(r.g_idle),
        epochs: epoch(
          r.g_account,
          r.g_child,
          r.g_epoch,
          r.g_core,
          optional ? Number(optional.security_epoch) : undefined,
        ),
      },
      session: {
        id: r.session_id,
        grantId: r.session_grant,
        state: r.session_state,
        issuedAtMs: Number(r.s_start),
        expiresAtMs: Number(r.s_end),
        idleExpiresAtMs: Number(r.s_end),
        epochs: epoch(
          r.s_account,
          r.s_child,
          r.s_grant,
          r.s_core,
          optional ? Number(optional.security_epoch) : undefined,
        ),
      },
      currentEpochs: current,
      policy: { available: true, purposeVersions: versions },
      consents,
      providerApprovals: approvals,
    },
  });
  if (!decision.allowed) throw decision.reason === 'provider_unapproved' ? missingApproval() : forbidden();
  return {
    scope,
    approvalId,
    validUntilMs: Math.min(
      Number(retention.valid_until_ms),
      Number(r.g_end),
      Number(r.g_idle),
      Number(r.s_end),
      ...Object.values(approvals).map((a) => a.validUntilMs),
      ...Object.values(consents).map((a) => a.validUntilMs ?? Infinity),
    ),
    ageBand: decision.context.ageBand,
    epochs: current,
    noticeId: r.notice_id,
    now,
    outputLifetimeMs: Number(retention.output_lifetime_ms),
    historyLifetimeMs: Number(retention.history_lifetime_ms),
  };
}
