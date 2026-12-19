import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  PrimaryConnectionRegistration,
} from "../src/connection/catalog.ts";
import { BearerConnectionTarget, PrimaryConnectionTarget } from "../src/connection/model.ts";
import type { FakeHost } from "../testkit/FakeHost.ts";
import * as Story from "../testkit/story/Story.ts";

const { Client, Connection, Host, Network } = Story;

const primarySpace = (host: FakeHost, label: string) =>
  new PrimaryConnectionRegistration({
    target: new PrimaryConnectionTarget({
      environmentId: host.environmentId,
      label,
      httpBaseUrl: host.httpBaseUrl,
      wsBaseUrl: host.wsBaseUrl,
      baskuleSpace: true,
    }),
  });

describe("Spec: Baskule Spaces", () => {
  it.effect("keeps the platform's space names when the server reports its machine name", () => {
    const web = Host.define("env-space-web", {
      label: "space-cell",
      httpBaseUrl: "https://web.example.test",
    });
    const mobile = Host.define("env-space-mobile", {
      label: "space-cell",
      httpBaseUrl: "https://mobile.example.test",
    });

    return Story.make({ name: "space-platform-names", hosts: [web, mobile] })(
      Story.do("publish a web space and a mobile space", (state) => {
        const host = state.host(mobile);
        const connectionId = "baskule:team";
        return state.platform.setPlatformRegistrations([
          primarySpace(state.host(web), "Personal"),
          new BearerConnectionRegistration({
            target: new BearerConnectionTarget({
              environmentId: host.environmentId,
              label: "Team",
              connectionId,
              baskuleSpace: true,
            }),
            profile: new BearerConnectionProfile({
              connectionId,
              environmentId: host.environmentId,
              label: "Team",
              httpBaseUrl: host.httpBaseUrl,
              wsBaseUrl: host.wsBaseUrl,
              authorization: "front-session",
            }),
            credential: new BearerConnectionCredential({ token: "session-token" }),
          }),
        ]);
      }),
      Client.awaitConnected(web, { minGeneration: 1 }),
      Client.awaitConnected(mobile, { minGeneration: 1 }),
      Story.do("report the machine name", (state) =>
        Effect.gen(function* () {
          for (const box of [web, mobile]) {
            expect(
              yield* state.registry().followServerLabel(box.environmentId, "space-cell"),
            ).toEqual(Option.none());
          }
        }),
      ),
      Connection.expectEntry(web, { label: "Personal" }),
      Connection.expectEntry(mobile, { label: "Team" }),
    );
  });

  it.effect.each([
    { authorization: "front-session", header: "Bearer session-token" },
    { authorization: "anonymous", header: null },
  ] as const)(
    "prepares $authorization spaces under a base path without a token exchange or socket ticket",
    ({ authorization, header }) => {
      const space = Host.define("env-space-prepare", {
        label: "Acme",
        httpBaseUrl: "http://front.example.test",
      });
      const connectionId = "baskule:acme";
      const descriptorPath = "/s/acme/.well-known/t3/environment";

      return Story.make({
        name: `space-prepare-${authorization}`,
        hosts: [space],
        seedStorage: (storage) => {
          if (header !== null) {
            storage.credentials.set(
              connectionId,
              new BearerConnectionCredential({ token: "session-token" }),
            );
          }
        },
      })(
        Story.do("prepare the space", (state) =>
          Effect.gen(function* () {
            const host = state.host(space);
            host.setHttpHandler(descriptorPath, () =>
              Effect.succeed(Response.json(host.descriptor)),
            );
            const prepared = yield* state.resolver().prepare({
              target: new BearerConnectionTarget({
                environmentId: host.environmentId,
                label: "Acme",
                connectionId,
              }),
              profile: Option.some(
                new BearerConnectionProfile({
                  connectionId,
                  environmentId: host.environmentId,
                  label: "Acme",
                  httpBaseUrl: "http://front.example.test/s/acme/",
                  wsBaseUrl: "ws://front.example.test/s/acme/",
                  authorization,
                }),
              ),
              enabled: true,
            });

            const socketUrl = new URL(prepared.socketUrl);
            expect(socketUrl.origin + socketUrl.pathname).toBe("ws://front.example.test/s/acme/ws");
            expect(socketUrl.searchParams.has("wsTicket")).toBe(false);
            expect(prepared.httpBaseUrl).toBe("http://front.example.test/s/acme/");
            expect(prepared.httpAuthorization).toEqual(
              header === null ? null : { _tag: "Bearer", token: "session-token" },
            );
            expect(prepared.socketHeaders).toEqual(
              header === null ? undefined : { authorization: header },
            );
            expect(
              host.httpRequests.map((request) => [
                request.pathname,
                request.headers["authorization"] ?? null,
              ]),
            ).toEqual([[descriptorPath, header]]);
          }),
        ),
      );
    },
  );

  it.effect("caps hosted space retry delays and wakes on visibility and online changes", () => {
    const space = Host.define("env-space-retry", {
      label: "Personal",
      httpBaseUrl: "https://retry.example.test",
    });
    const awaitBackoff = (attempt: number, options?: { readonly elapse: true }) =>
      Story.do(`await backoff attempt ${attempt}`, (state) =>
        Effect.gen(function* () {
          const backoff = yield* state.awaitState(
            space.environmentId,
            (value) => value.phase === "backoff" && value.attempt === attempt,
          );
          const delay = (backoff.retryAt ?? 0) - (yield* Clock.currentTimeMillis);
          expect(delay).toBeGreaterThanOrEqual(200);
          expect(delay).toBeLessThanOrEqual(attempt === 1 ? 400 : 1_500);
          if (options?.elapse) yield* TestClock.adjust(delay);
        }),
      );

    return Story.make({ name: "space-retry-window", hosts: [space] })(
      Connection.setEndpoint(space, { failSocketOpen: true }),
      Story.do("publish the space", (state) =>
        state.platform.setPlatformRegistrations([primarySpace(state.host(space), "Personal")]),
      ),
      ...[1, 2, 3, 4].map((attempt) => awaitBackoff(attempt, { elapse: true })),
      awaitBackoff(5),

      Network.wakeup("application-active"),
      awaitBackoff(1),

      Network.setStatus("offline"),
      Story.do("return online and expect an immediate attempt", (state) =>
        Effect.gen(function* () {
          yield* state.awaitState(
            space.environmentId,
            (value) => value.phase === "backoff" && value.network === "unknown",
          );
          const attempts = state.host(space).sockets.length;
          yield* state.platform.setNetworkStatus("online");
          yield* state.awaitState(
            space.environmentId,
            (value) => value.phase === "backoff" && value.network === "online",
          );
          expect(state.host(space).sockets.length).toBeGreaterThan(attempts);
        }),
      ),
      Connection.setEndpoint(space, { failSocketOpen: false }),
      Story.advance("1500 millis"),
      Client.awaitConnected(space, { minGeneration: 1 }),
    );
  });
});
