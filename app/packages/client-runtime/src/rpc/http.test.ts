import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { makeEnvironmentHttpApiGroupClient, makeEnvironmentHttpApiUrlBuilder } from "./http.ts";

const recordingClient = (requested: Array<string>) =>
  HttpClient.make((request, url) => {
    requested.push(url.toString());
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })));
  });

const metadataClient = (httpClient: HttpClient.HttpClient, httpBaseUrl: string) =>
  makeEnvironmentHttpApiGroupClient(httpBaseUrl, "metadata").pipe(
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

describe("environment HTTP API clients", () => {
  it.effect("reuse each route on the same HTTP client and preserve hosted space prefixes", () =>
    Effect.gen(function* () {
      const toFirst: Array<string> = [];
      const toSecond: Array<string> = [];
      const first = recordingClient(toFirst);
      const second = recordingClient(toSecond);

      const client = yield* metadataClient(first, "https://a.test/s/sp1");
      expect(yield* metadataClient(first, "https://a.test/s/sp1/")).toBe(client);

      yield* Effect.ignore(client.descriptor());
      yield* Effect.ignore((yield* metadataClient(first, "https://b.test/")).descriptor());
      yield* Effect.ignore((yield* metadataClient(second, "https://a.test/")).descriptor());
      expect(toFirst).toEqual([
        "https://a.test/s/sp1/.well-known/t3/environment",
        "https://b.test/.well-known/t3/environment",
      ]);
      expect(toSecond).toEqual(["https://a.test/.well-known/t3/environment"]);

      expect(makeEnvironmentHttpApiUrlBuilder("https://a.test/s/sp1")).toBe(
        makeEnvironmentHttpApiUrlBuilder("https://a.test/s/sp1/"),
      );
      expect(makeEnvironmentHttpApiUrlBuilder("https://b.test/").metadata.descriptor()).toBe(
        "https://b.test/.well-known/t3/environment",
      );
    }),
  );
});
