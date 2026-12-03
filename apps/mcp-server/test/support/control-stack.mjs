// Local integration assembly. It has no hosted config loader and cannot load real provider credentials.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import express from 'express';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { withControlDatabase } from './control-database.mjs';
import { startSyntheticIdentity } from './control-identity-fixture.mjs';
import { createFirstPartyApps } from '../../src/auth/firstParty.ts';
import { createReceiptVerifier } from '../../src/auth/consentReceipts.ts';
import { deliverNextParentMail } from '../../src/auth/parentIdentityServices.ts';
import { dispatchNextVerification } from '../../src/auth/consentRoutes.ts';
import { syntheticPlayTargets } from '../../src/auth/activatedPlay.ts';
import { createActivatedAgentRouter } from '../../../agent-service/src/activatedAgent.ts';
import { createPrivacyWorker } from '../../src/auth/privacyWorker.ts';

const noticeText = `Kidbot family setup — synthetic verification notice, December 2026.
In this local test, the operator is the Kidbot test team. Questions and withdrawal requests use Family settings.
Core play uses the child's age band, short-lived play inputs, moderation and generated outputs. A supervising adult must check physical science activities. Core processing uses the local synthetic agent and private database. This test sends no prompts to an AI vendor.
Optional activity history stores activity type, time and outcome for up to 30 days. Microphone input and speech playback are separate choices. This installation has no approved speech processor.
Generated content expires after 24 hours. Downloaded copies stay on the device. Deletion progress distinguishes active data, processors and backup expiry. Review, export, withdraw or delete in Family settings.
A separate synthetic verifier checks the adult's declaration and returns signed evidence. This notice is for invented accounts only.`;

export async function withControlStack(
  run,
  { attestStoreReady: externalAttestation = async () => true, standalone = false } = {},
) {
  if (process.env.NODE_ENV !== 'test')
    throw new Error('Only a hermetic local test may run the synthetic family installation');
  return withControlDatabase(
    async ({ first, second }) => {
      const servers = [];
      let runtime, identity;
      const listen = async (hostname) => {
        const app = express();
        const server = app.listen(0, '127.0.0.1');
        servers.push(server);
        await once(server, 'listening');
        return { app, origin: 'http://' + hostname + ':' + server.address().port };
      };
      try {
        const parent = await listen('parent.localhost'),
          play = await listen('play.localhost');
        const internal = await listen('127.0.0.1'),
          agent = await listen('127.0.0.1');
        let offset = 0;
        const now = () => Date.now() + offset;
        const advance = (ms) => {
          if (!Number.isSafeInteger(ms) || ms < 0) throw new Error('Invalid fixture time');
          offset += ms;
        };
        identity = await startSyntheticIdentity({ parentOrigin: parent.origin, now });
        const id = randomUUID(),
          issuer = 'https://synthetic-verifier.invalid',
          audience = 'kidbot-local-receipts';
        const keys = await generateKeyPair('ES256', { extractable: true });
        const verify = await createReceiptVerifier({
          issuer,
          audience,
          keys: [
            {
              ...(await exportJWK(keys.publicKey)),
              kid: 'local-ceremony',
              alg: 'ES256',
              use: 'sig',
            },
          ],
        });
        const pending = new Map();
        let restoreHold = false,
          cleanupCalls = 0;
        const attestStoreReady = async () => !restoreHold && (await externalAttestation());
        const d = {
          ...identity,
          pool: first,
          now,
          attestStoreReady,
          parentOrigin: parent.origin,
          playOrigin: play.origin,
          jurisdiction: 'synthetic-local',
          notice: { id, text: noticeText },
          identityKeys: { encryption: randomBytes(32), index: randomBytes(32) },
          verifier: {
            issuer,
            verify,
            begin: async (order) => {
              pending.set(order.attemptId, order);
            },
          },
        };
        const hash = createHash('sha256').update(noticeText).digest();
        await first.query(
          `INSERT INTO kidbot.notice_version
        (id,content_digest,policy_version,recipient_version,jurisdiction,method_version,published_at_ms)
        VALUES($1,$2,'local-notice-v1','local-recipients-v1',$3,'synthetic-ceremony-v1',$4)`,
          [id, hash, d.jurisdiction, now()],
        );
        await first.query('INSERT INTO kidbot.current_notice VALUES ($1,$2)', [d.jurisdiction, id]);
        const targets = syntheticPlayTargets();
        const until = now() + 90 * 86400000;
        await first.query(
          'INSERT INTO kidbot.retention_policy(notice_id,evidence_digest,valid_from_ms,valid_until_ms) VALUES($1,$2,0,$3)',
          [id, hash, until],
        );
        for (const [stage, t] of Object.entries(targets)) {
          await first.query(
            `INSERT INTO kidbot.processor_approval
          (notice_id,purpose,processor,project,endpoint,model,modality,evidence_digest,effective_at_ms,expires_at_ms)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,0,$9) ON CONFLICT DO NOTHING`,
            [
              id,
              stage === 'history' ? 'metadata_history' : 'core_play',
              t.processor,
              t.project,
              t.endpoint,
              t.model,
              t.modality,
              hash,
              until,
            ],
          );
        }
        const pairing = {
          pool: first,
          now,
          keys: { digest: randomBytes(32), envelope: randomBytes(32) },
          canBootstrap: async () => true,
          allowRenewal: async (c, parentId, childId, time) => {
            const { rowCount } = await c.query(
              `SELECT 1 FROM kidbot.effective_child_consent($1,$2,'core_play',$3) e
            JOIN kidbot.verification_receipt v ON v.id=e.receipt_id AND v.issuer=$4
            JOIN kidbot.retention_policy r ON r.notice_id=e.notice_id AND r.valid_from_ms<=$3 AND r.valid_until_ms>$3
            JOIN kidbot.processor_approval a ON a.notice_id=e.notice_id AND a.purpose='core_play'
            AND a.processor=$5 AND a.project=$6 AND a.endpoint=$7 AND a.model=$8 AND a.modality=$9
            AND a.revoked_at_ms IS NULL AND a.effective_at_ms<=$3 AND a.expires_at_ms>$3`,
              [
                parentId,
                childId,
                time,
                issuer,
                targets.execute.processor,
                targets.execute.project,
                targets.execute.endpoint,
                targets.execute.model,
                targets.execute.modality,
              ],
            );
            return rowCount === 1;
          },
        };
        const token = randomBytes(32).toString('base64url');
        let dispatches = 0;
        agent.app.use('/internal/execute-job', (_req, _res, next) => {
          dispatches++;
          next();
        });
        agent.app.use(
          '/internal/execute-job',
          createActivatedAgentRouter({
            mode: 'synthetic',
            authorityOrigin: internal.origin,
            serviceToken: token,
          }),
        );
        const services = createFirstPartyApps({
          consent: d,
          pairing,
          work: {
            pool: first,
            now,
            pairing,
            agentOrigin: agent.origin,
            digestKey: randomBytes(32),
            serviceToken: token,
            mode: 'synthetic',
            targets,
            attestStoreReady,
          },
        });
        parent.app.use(services.parent);
        play.app.use(services.play);
        internal.app.use(services.internal);
        runtime = services.runtime;
        // These three adapters own only this ephemeral fixture's services.
        const absent = async (scope) => {
          cleanupCalls++;
          return {
            ...scope,
            outcome: 'absent',
            evidence: createHash('sha256')
              .update(JSON.stringify(['local-only', scope]))
              .digest(),
          };
        };
        const cleanup = createPrivacyWorker({
          pool: first,
          now,
          attestStoreReady,
          processor: absent,
          backups: absent,
          identity: async (scope) => {
            if (scope.childId !== null || scope.component !== 'identity')
              throw new Error('Account deletion scope required');
            const { rows } = await first.query(
              `SELECT i.issuer,i.subject FROM kidbot.parent_identity i
              JOIN kidbot.parent_account p ON p.id=i.parent_id JOIN kidbot.deletion_tombstone t ON t.parent_id=p.id
              JOIN kidbot.deletion_request r ON r.id=t.deletion_id AND r.parent_id=t.parent_id
              WHERE p.id=$1 AND p.state='deleting' AND t.deletion_id=$2 AND t.child_id IS NULL AND r.child_id IS NULL`,
              [scope.parentId, scope.deletionId],
            );
            if (rows.length !== 1) throw new Error('Original provider binding not uniquely established');
            const cleared = identity.eraseIdentity(rows[0]);
            cleanupCalls++;
            return {
              ...scope,
              outcome: cleared.outcome,
              evidence: createHash('sha256')
                .update(JSON.stringify(['owned-provider-inventory', scope, rows[0], cleared]))
                .digest(),
            };
          },
        });
        const pump = async () => {
          while (await dispatchNextVerification(d)) {
            /* drain owned synthetic orders */
          }
          while (await deliverNextParentMail(d)) {
            /* deliver to the private test inbox */
          }
          await runtime.whenIdle();
          await cleanup.drain();
        };
        const verifyPending = async (result = 'verified') => {
          await pump();
          const order = pending.values().next().value;
          if (!order) throw new Error('No submitted verification attempt');
          const { expiresAtMs: _, ...claims } = order;
          const ms = now();
          const raw = await new SignJWT({
            ...claims,
            relationship: true,
            result,
            verifiedAtMs: ms,
            validUntilMs: null,
          })
            .setIssuer(issuer)
            .setAudience(audience)
            .setJti(randomUUID())
            .setIssuedAt(Math.floor(ms / 1000))
            .setExpirationTime(Math.floor(ms / 1000) + 300)
            .setProtectedHeader({ alg: 'ES256', typ: 'kidbot-consent+jwt', kid: 'local-ceremony' })
            .sign(keys.privateKey);
          const response = await fetch(internal.origin + '/internal/consent-receipts', {
            method: 'POST',
            headers: { 'content-type': 'application/jwt' },
            body: raw,
          });
          if (response.status !== 202)
            throw new Error('Synthetic verifier evidence was rejected: ' + response.status);
          pending.delete(order.attemptId);
        };
        return await run({
          first,
          second,
          parentOrigin: parent.origin,
          playOrigin: play.origin,
          internalOrigin: internal.origin,
          now,
          advance,
          verifyPending,
          pump,
          identity,
          dispatchCount: () => dispatches,
          setRestoreHold: (value) => {
            restoreHold = value;
          },
          workerSinks: () => [pending.size, identity.inbox.length, cleanupCalls],
          workers: [() => dispatchNextVerification(d), () => deliverNextParentMail(d), () => cleanup.drain()],
        });
      } finally {
        if (runtime) await runtime.close();
        if (identity) await identity.close();
        await Promise.all(
          servers.map((server) => {
            server.closeAllConnections();
            return new Promise((resolve) => server.close(resolve));
          }),
        );
      }
    },
    { standalone },
  );
}
