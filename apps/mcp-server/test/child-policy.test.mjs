import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateChildPolicy as evaluate } from '../src/auth/childPolicy.ts';

const purposes = ['core_play', 'metadata_history', 'microphone_input', 'speech_playback'];
const epochKeys = ['account', 'coreConsent', 'child', 'device'];
const nowMs = 100_000;
const epochs = () => ({
  account: 3, coreConsent: 5, child: 7, device: 11,
  purposes: { core_play: 5, metadata_history: 13, microphone_input: 17, speech_playback: 19 },
});
const consent = (purpose) => ({
  parentId: 'parent-a', childId: 'child-a1', purpose, state: 'verified',
  policyVersion: 'policy-v1', receiptId: 'receipt-a',
  effectiveAtMs: 90_000, validUntilMs: null,
});
const approval = (purpose) => ({
  purpose, state: 'approved', policyVersion: 'policy-v1',
  effectiveAtMs: 90_000, validUntilMs: 200_000,
});
// Entirely invented, independently recreated records; no store, clock, or credentials.
const fixture = () => ({
  operation: 'core_play', nowMs,
  evidence: {
    principal: {
      kind: 'child_device', parentId: 'parent-a', childId: 'child-a1',
      deviceId: 'device-a1', grantId: 'grant-a1', sessionId: 'session-a1',
    },
    account: { id: 'parent-a', state: 'active' },
    child: { id: 'child-a1', ownerParentId: 'parent-a', state: 'active', ageBand: '7-9' },
    grant: {
      id: 'grant-a1', parentId: 'parent-a', childId: 'child-a1', deviceId: 'device-a1',
      state: 'active', issuedAtMs: 90_000, expiresAtMs: 300_000, idleExpiresAtMs: 250_000,
      epochs: epochs(),
    },
    session: {
      id: 'session-a1', grantId: 'grant-a1', state: 'active',
      issuedAtMs: 95_000, expiresAtMs: 110_000, idleExpiresAtMs: 105_000,
      epochs: epochs(),
    },
    policy: {
      available: true,
      purposeVersions: Object.fromEntries(purposes.map((purpose) => [purpose, 'policy-v1'])),
    },
    currentEpochs: epochs(),
    consents: { core_play: consent('core_play') },
    providerApprovals: { core_play: approval('core_play') },
  },
});
const allow = (input) => assert.deepEqual(evaluate(input), {
  allowed: true,
  context: {
    parentId: 'parent-a', childId: 'child-a1', deviceId: 'device-a1',
    grantId: 'grant-a1', sessionId: 'session-a1', ageBand: input.evidence.child.ageBand,
    purpose: input.operation,
  },
});
const deny = (input, reason) => assert.deepEqual(evaluate(input), { allowed: false, reason });

test('verified active child grant plays without a parent login or optional permissions', () => allow(fixture()));
for (const ageBand of ['4-6', '7-9', '10-12']) {
  test(`play context uses the authoritative ${ageBand} age band`, () => {
    const input = fixture(); input.evidence.child.ageBand = ageBand; allow(input);
  });
}
for (const kind of ['parent', 'recovery', 'legacy', 'anonymous', 'activation', undefined]) {
  test(`${kind} principal cannot substitute for a child-device session`, () => {
    const input = fixture(); input.evidence.principal.kind = kind; deny(input, 'child_principal_required');
  });
}
for (const operation of ['parent_settings', 'consent_change', 'recovery', 'export', 'delete', 'device_management', 'switch_profile', 'activate', 'renew', 'unknown', undefined]) {
  test(`child device cannot perform ${operation}`, () => {
    const input = fixture(); input.operation = operation; deny(input, 'operation_forbidden');
  });
}
const relations = [
  ['principal', 'parentId'], ['principal', 'childId'], ['principal', 'deviceId'],
  ['principal', 'grantId'], ['principal', 'sessionId'], ['account', 'id'],
  ['child', 'id'], ['child', 'ownerParentId'], ['grant', 'id'],
  ['grant', 'parentId'], ['grant', 'childId'], ['grant', 'deviceId'],
  ['session', 'id'], ['session', 'grantId'],
];
for (const [record, key] of relations) {
  test(`cross-parent/profile/device substitution in ${record}.${key} denies`, () => {
    const input = fixture(); input.evidence[record][key] = 'other-household'; deny(input, 'relation_mismatch');
  });
  test(`missing ${record}.${key} denies instead of equating missing IDs`, () => {
    const input = fixture(); delete input.evidence[record][key]; deny(input, 'invalid_evidence');
  });
}
for (const state of ['onboarding', 'locked', 'recovery_restricted', 'deleting', 'deleted', undefined]) {
  test(`account ${state} denies even with previously verified consent`, () => {
    const input = fixture(); input.evidence.account.state = state; deny(input, 'account_inactive');
  });
}
for (const record of ['child', 'grant', 'session']) {
  for (const state of ['pending', 'suspended', 'revoked', 'expired', 'deleting', 'deleted', undefined]) {
    test(`${record} ${state} denies`, () => {
      const input = fixture(); input.evidence[record].state = state; deny(input, `${record}_inactive`);
    });
  }
}
for (const state of ['pending', 'rejected', 'revoked', 'expired', 'renewal_required', undefined]) {
  test(`core consent ${state} cannot be bypassed with account verification or optional history`, () => {
    const input = fixture(); input.evidence.consents.core_play.state = state;
    input.evidence.consents.metadata_history = consent('metadata_history');
    input.evidence.account.emailVerified = true; deny(input, 'consent_required');
  });
}
for (const purpose of purposes) {
  test(`missing ${purpose} consent denies that purpose`, () => {
    const input = fixture(); input.operation = purpose;
    input.evidence.providerApprovals[purpose] = approval(purpose);
    delete input.evidence.consents[purpose]; deny(input, 'consent_required');
  });
  test(`verified ${purpose} with scoped approval permits only that purpose`, () => {
    const input = fixture(); input.operation = purpose;
    input.evidence.consents[purpose] = consent(purpose);
    input.evidence.providerApprovals[purpose] = approval(purpose); allow(input);
  });
}
for (const [key, value, reason] of [
  ['parentId', 'parent-b', 'relation_mismatch'], ['childId', 'child-a2', 'relation_mismatch'],
  ['purpose', 'metadata_history', 'consent_required'], ['receiptId', '', 'consent_required'],
  ['policyVersion', 'policy-v0', 'consent_policy_mismatch'],
  ['effectiveAtMs', nowMs + 1, 'consent_expired'], ['validUntilMs', nowMs, 'consent_expired'],
  ['validUntilMs', nowMs - 1, 'consent_expired'], ['validUntilMs', undefined, 'invalid_evidence'],
]) {
  test(`consent ${key}=${value} denies`, () => {
    const input = fixture(); input.evidence.consents.core_play[key] = value; deny(input, reason);
  });
}
for (const purpose of purposes.slice(1)) {
  test(`withdrawing ${purpose} leaves core play eligible`, () => {
    const input = fixture(); input.evidence.consents[purpose] = { ...consent(purpose), state: 'revoked' };
    input.evidence.currentEpochs.purposes[purpose] += 1; allow(input);
    input.operation = purpose; deny(input, 'consent_required');
  });
  test(`optional ${purpose} does not substitute for core consent`, () => {
    const input = fixture(); input.operation = purpose;
    input.evidence.consents = { [purpose]: consent(purpose) }; deny(input, 'consent_required');
  });
}
for (const record of ['grant', 'session']) {
  for (const deadline of ['expiresAtMs', 'idleExpiresAtMs']) {
    for (const offset of [-1, 0, 1]) {
      test(`${record}.${deadline} at server now ${offset < 0 ? 'before' : offset === 0 ? 'equal to' : 'after'} deadline`, () => {
        const input = fixture(); input.evidence[record][deadline] = nowMs - offset;
        if (offset < 0) allow(input); else deny(input, `${record}_expired`);
      });
    }
  }
  test(`${record} issued in the future denies`, () => {
    const input = fixture(); input.evidence[record].issuedAtMs = nowMs + 1;
    deny(input, `${record}_expired`);
  });
  for (const key of epochKeys) {
    test(`${record} with stale ${key} epoch denies after revocation or recovery`, () => {
      const input = fixture(); input.evidence[record].epochs[key] -= 1; deny(input, 'stale_epoch');
    });
    test(`${record} with future ${key} epoch denies`, () => {
      const input = fixture(); input.evidence[record].epochs[key] += 1; deny(input, 'stale_epoch');
    });
  }
  for (const purpose of purposes) {
    test(`${record} stale ${purpose} epoch denies affected work`, () => {
      const input = fixture(); input.operation = purpose;
      input.evidence.consents[purpose] = consent(purpose);
      input.evidence.providerApprovals[purpose] = approval(purpose);
      input.evidence[record].epochs.purposes[purpose] -= 1; deny(input, 'stale_epoch');
    });
  }
}
for (const value of [false, undefined, 'true']) {
  test(`trusted policy availability ${value} denies`, () => {
    const input = fixture(); input.evidence.policy.available = value; deny(input, 'policy_unavailable');
  });
}
test('missing required policy version denies', () => {
  const input = fixture(); delete input.evidence.policy.purposeVersions.core_play;
  deny(input, 'policy_unavailable');
});
for (const [key, value] of [
  ['state', 'pending'], ['state', 'revoked'], ['purpose', 'microphone_input'],
  ['policyVersion', 'policy-v0'], ['validUntilMs', nowMs], ['effectiveAtMs', nowMs + 1],
]) {
  test(`provider ${key}=${value} cannot authorize processing`, () => {
    const input = fixture(); input.evidence.providerApprovals.core_play[key] = value;
    deny(input, 'provider_unapproved');
  });
}
test('missing provider approval denies instead of defaulting to permitted', () => {
  const input = fixture(); input.evidence.providerApprovals = {}; deny(input, 'provider_unapproved');
});
for (const record of ['principal', 'account', 'child', 'grant', 'session', 'currentEpochs', 'consents', 'providerApprovals']) {
  test(`missing ${record} fails closed`, () => {
    const input = fixture(); delete input.evidence[record]; deny(input, 'invalid_evidence');
  });
}
test('missing trusted policy fails closed', () => {
  const input = fixture(); delete input.evidence.policy; deny(input, 'policy_unavailable');
});
for (const value of [null, undefined, {}, { operation: 'core_play', nowMs, evidence: null }]) {
  test(`incomplete top-level evidence ${JSON.stringify(value)} fails closed`, () => deny(value, 'invalid_evidence'));
}
for (const value of [NaN, Infinity, -1, 1.5, '100000', undefined]) {
  test(`malformed server time ${value} denies`, () => {
    const input = fixture(); input.nowMs = value; deny(input, 'invalid_evidence');
  });
  test(`malformed grant deadline ${value} denies`, () => {
    const input = fixture(); input.evidence.grant.expiresAtMs = value; deny(input, 'invalid_evidence');
  });
  test(`malformed authoritative epoch ${value} denies`, () => {
    const input = fixture(); input.evidence.currentEpochs.device = value; deny(input, 'invalid_evidence');
  });
}
test('unsupported child age band cannot enter permitted play', () => {
  const input = fixture(); input.evidence.child.ageBand = 'adult'; deny(input, 'invalid_evidence');
});
test('revocation fences repeated queued/late eligibility checks without changing the old snapshot', () => {
  const input = fixture(); allow(input);
  input.evidence.currentEpochs.device += 1; deny(input, 'stale_epoch');
  input.evidence.currentEpochs.device += 1; deny(input, 'stale_epoch');
});
test('recovery completion with fresh consent cannot resurrect old session epochs', () => {
  const input = fixture(); input.evidence.account.state = 'recovery_restricted'; deny(input, 'account_inactive');
  input.evidence.account.state = 'active'; input.evidence.currentEpochs.account += 1;
  input.evidence.consents.core_play = consent('core_play'); deny(input, 'stale_epoch');
});
test('evaluations never mutate frozen evidence or return privileged/extra fields', () => {
  const freeze = (value) => {
    if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
    return value;
  };
  const input = fixture(); input.evidence.principal.privilegedToken = 'synthetic-unused';
  input.evidence.child.displayName = 'Preset Blue Fox';
  freeze(input); allow(input); allow(input);
  assert.equal(JSON.stringify(evaluate(input)).includes('synthetic-unused'), false);
});
