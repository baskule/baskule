import { describe, expect, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as EnvironmentCredentials from "../src/environments/EnvironmentCredentials.ts";
import * as RelaySchema from "../src/persistence/schema.ts";
import * as Crypto from "../testkit/story/Crypto.ts";
import * as Story from "../testkit/story/Story.ts";

describe("Spec: Auth, Linking, and DPoP", () => {
  const story = Story.make({ name: "auth-and-linking" });

  it.effect(
    "authenticates via session JWT or OAuth fallback and surfaces Cloudflare pauses with Retry-After",
    () => {
      const alice = Story.User.ref("user_auth");
      const pausedHost = Story.Host.ref("env-paused");
      return story(
        Story.User.listEnvironments(alice, { auth: "none" }),
        Story.status(401),

        Story.User.listEnvironments(alice, { auth: "invalid" }),
        Story.status(401),

        Story.User.listEnvironments(alice, { auth: "session" }),
        Story.ok({ environments: [] }),

        Story.User.listEnvironments(alice, { auth: "oauth" }),
        Story.ok({ environments: [] }),

        Story.Cloudflare.pauseFor("45 seconds"),
        Story.User.startLink(alice),
        Story.ok(),
        Story.User.completeLink(alice, pausedHost),
        Story.status(503),
        Story.header("retry-after", "45"),
      );
    },
  );

  it.effect(
    "links managed and publish-only hosts, transfers ownership on re-link, and guards proofs",
    () => {
      const owner = Story.User.ref("user_owner");
      const coworker = Story.User.ref("user_coworker");
      const box = Story.Host.ref("env-managed-1", { label: "Mac Studio" });
      const coworkerBox = Story.Host.ref("env-coworker-1", { label: "Coworker Box" });
      const publishOnly = Story.Host.ref("env-publish-only");
      const fresh = Story.Host.ref("env-tampered");
      const impostor = Story.Host.impostorOf(box);
      const replayJti = Crypto.randomJti();

      return story(
        // Managed link provisions tunnel + DNS.
        Story.User.link(owner, box),
        Story.expect("tunnel + DNS allocated", ({ ctx }) => {
          expect(ctx.cloudflare.tunnels.size).toBe(1);
          expect(ctx.cloudflare.dnsRecords.size).toBe(1);
        }),

        // Re-linking the same proven host key under coworker revokes owner's link.
        Story.User.link(coworker, box),
        Story.expect("ownership switched to coworker", ({ ctx }) =>
          Effect.promise(() =>
            ctx.db
              .select()
              .from(RelaySchema.relayEnvironmentLinks)
              .where(eq(RelaySchema.relayEnvironmentLinks.environmentId, box.id)),
          ).pipe(
            Effect.map((rows) => {
              expect(rows.find((r) => r.userId === owner.userId)?.revokedAt).not.toBeNull();
              expect(rows.find((r) => r.userId === coworker.userId)?.revokedAt).toBeNull();
            }),
          ),
        ),

        // Restore owner and link a publish-only host (no tunnel allocated).
        Story.User.link(owner, box),
        Story.User.link(coworker, coworkerBox),
        Story.User.link(owner, publishOnly, {
          managedTunnelsEnabled: false,
          endpoint: {
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773",
            providerKind: "manual",
          },
        }),
        Story.response("publish-only link has no tunnel runtime", (res) => {
          expect(res.body).toMatchObject({
            endpointRuntime: null,
            endpoint: { providerKind: "manual" },
          });
        }),
        Story.User.listEnvironments(owner),
        Story.response("owner sees both linked hosts", (res) => {
          const ids = (
            res.body as { readonly environments: ReadonlyArray<{ readonly environmentId: string }> }
          ).environments
            .map((e) => e.environmentId)
            .toSorted();
          expect(ids).toEqual([box.id, publishOnly.id]);
        }),

        // Tampered environmentId is rejected.
        Story.User.startLink(owner, { managedTunnelsEnabled: false }),
        Story.ok(),
        Story.User.completeLink(owner, fresh, {
          managedTunnelsEnabled: false,
          tamperEnvironmentId: "env-evil",
        }),
        Story.status(400),

        // Replayed proof jti is rejected even against a fresh challenge.
        Story.User.completeLink(owner, fresh, { managedTunnelsEnabled: false, jti: replayJti }),
        Story.ok(),
        Story.User.startLink(owner, { managedTunnelsEnabled: false }),
        Story.ok(),
        Story.User.completeLink(owner, fresh, { managedTunnelsEnabled: false, jti: replayJti }),
        Story.status(400, { reason: "replayed_nonce" }),

        // Active link refuses a swapped Ed25519 host key.
        Story.User.startLink(owner),
        Story.ok(),
        Story.User.completeLink(owner, impostor),
        Story.status(400, { reason: "environment_key_mismatch" }),

        // Unlink revokes DB link + credential and clears held hook inbox even if Cloudflare delete fails,
        // without touching coworker's link.
        Story.Cloudflare.failTunnelOp("tunnel.delete"),
        Story.User.unlink(owner, box),
        Story.status(500),
        Story.expect("owner revoked, hook inbox cleared, coworker intact", (state) =>
          Effect.gen(function* () {
            expect(state.ctx.hookInbox.clearedEndpoints).toHaveLength(1);
            const ownerRows = yield* Effect.promise(() =>
              state.ctx.db
                .select()
                .from(RelaySchema.relayEnvironmentLinks)
                .where(eq(RelaySchema.relayEnvironmentLinks.environmentId, box.id)),
            );
            expect(ownerRows.find((r) => r.userId === owner.userId)?.revokedAt).not.toBeNull();
            const coworkerRows = yield* Effect.promise(() =>
              state.ctx.db
                .select()
                .from(RelaySchema.relayEnvironmentLinks)
                .where(eq(RelaySchema.relayEnvironmentLinks.environmentId, coworkerBox.id)),
            );
            expect(coworkerRows[0]?.revokedAt).toBeNull();

            const cred = state.getLinkedHost(box).environmentCredential;
            const auth = yield* state.ctx
              .run(
                Effect.flatMap(EnvironmentCredentials.EnvironmentCredentials, (creds) =>
                  creds.authenticate(cred),
                ),
              )
              .pipe(Effect.orDie);
            expect(Option.isNone(auth)).toBe(true);
          }),
        ),
      );
    },
  );

  it.effect(
    "enforces DPoP token exchange, access-token hash binding, clock windows, and replay protection",
    () => {
      const alice = Story.User.ref("user_dpop");
      const box = Story.Host.ref("env-dpop");
      const dpop = Story.Dpop.ref("mobile");

      return story(
        Story.User.link(alice, box),
        Story.User.exchangeDpop(alice, {
          dpop,
          scope: "environment:connect environment:status",
          jti: "exchange-jti-1",
        }),
        Story.ok(),

        // Replaying the exact exchange proof fails.
        Story.User.exchangeDpop(alice, {
          dpop,
          scope: "environment:connect environment:status",
          replayLast: true,
        }),
        Story.status(401),

        // Missing ath or stale proof outside ±300s is rejected.
        Story.User.checkStatus(alice, box, { dpop, missingAth: true }),
        Story.status(401),
        Story.User.checkStatus(alice, box, { dpop, iatOffsetSeconds: -301 }),
        Story.status(401),

        // Future-skewed proof (+250s within ±300s tolerance) succeeds once and stays rejected
        // past +300s until its own window closes.
        Story.User.checkStatus(alice, box, { dpop, iatOffsetSeconds: 250, jti: "future-jti-1" }),
        Story.ok({ status: "online" }),

        Story.advance("310 seconds"),
        Story.cron(),
        Story.User.checkStatus(alice, box, { dpop, replayLast: true }),
        Story.status(401),
      );
    },
  );

  it.effect(
    "applies environment credential revocation and restoration at once, and prunes old revoked credentials",
    () => {
      const alice = Story.User.ref("user_creds");
      const box = Story.Host.ref("env-creds");

      const authIs = (expected: boolean) =>
        Story.expect(`credential authenticates = ${String(expected)}`, (state) =>
          Effect.gen(function* () {
            const cred = state.getLinkedHost(box).environmentCredential;
            const result = yield* state.ctx
              .run(
                Effect.flatMap(EnvironmentCredentials.EnvironmentCredentials, (creds) =>
                  creds.authenticate(cred),
                ),
              )
              .pipe(Effect.orDie);
            expect(Option.isSome(result)).toBe(expected);
          }),
        );

      return story(
        Story.User.link(alice, box, { managedTunnelsEnabled: false }),
        authIs(true),

        // baskule: credentials are read from the database on every request, never from a cache.
        Story.do("revoke credential directly in DB", ({ ctx }) =>
          Effect.promise(() =>
            ctx.db
              .update(RelaySchema.relayEnvironmentCredentials)
              .set({ revokedAt: DateTime.formatIso(DateTime.makeUnsafe(Story.DEFAULT_START_TIME)) })
              .where(eq(RelaySchema.relayEnvironmentCredentials.environmentId, box.id)),
          ),
        ),
        authIs(false),

        Story.do("restore credential in DB", ({ ctx }) =>
          Effect.promise(() =>
            ctx.db
              .update(RelaySchema.relayEnvironmentCredentials)
              .set({ revokedAt: null })
              .where(eq(RelaySchema.relayEnvironmentCredentials.environmentId, box.id)),
          ),
        ),
        authIs(true),

        // Cron prunes revoked credentials older than 30 days while keeping 29-day ones.
        Story.do("seed 31d and 29d revoked credentials", (state) =>
          Effect.gen(function* () {
            const nowMs = yield* Clock.currentTimeMillis;
            const daysAgo = (days: number) =>
              DateTime.formatIso(DateTime.makeUnsafe(nowMs - days * 86_400_000));
            const pubKey = state.ensureHost(box).publicKeyPem;
            yield* Effect.promise(() =>
              state.ctx.db.insert(RelaySchema.relayEnvironmentCredentials).values([
                {
                  credentialId: "cred-old-revoked",
                  environmentId: "env-old",
                  environmentPublicKey: pubKey,
                  credentialHash: "hash-old-revoked",
                  revokedAt: daysAgo(31),
                  createdAt: daysAgo(90),
                  updatedAt: daysAgo(31),
                },
                {
                  credentialId: "cred-recent-revoked",
                  environmentId: "env-recent",
                  environmentPublicKey: pubKey,
                  credentialHash: "hash-recent-revoked",
                  revokedAt: daysAgo(29),
                  createdAt: daysAgo(90),
                  updatedAt: daysAgo(29),
                },
              ]),
            );
          }),
        ),
        Story.cron(),
        Story.expect("only 31d revoked credential pruned", ({ ctx }) =>
          Effect.promise(() => ctx.db.select().from(RelaySchema.relayEnvironmentCredentials)).pipe(
            Effect.map((rows) => {
              const ids = rows.map((r) => r.credentialId);
              expect(ids).not.toContain("cred-old-revoked");
              expect(ids).toContain("cred-recent-revoked");
            }),
          ),
        ),
      );
    },
  );
});
