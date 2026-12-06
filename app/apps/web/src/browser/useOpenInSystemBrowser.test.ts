import { EnvironmentId } from "@t3tools/contracts";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { useOpenInSystemBrowser } from "./useOpenInSystemBrowser";

const { openExternal, resolveReachableExternalServerUrl } = vi.hoisted(() => ({
  openExternal: vi.fn(),
  resolveReachableExternalServerUrl: vi.fn(),
}));

vi.mock("~/localApi", () => ({
  readLocalApi: () => ({ shell: { openExternal } }),
}));
vi.mock("./browserTargetResolver", () => ({ resolveReachableExternalServerUrl }));

const environmentId = EnvironmentId.make("environment-1");

beforeEach(() => vi.clearAllMocks());

it.each([
  "mailto:team@example.test",
  "tel:+15550100",
  "vscode://file/tmp/test.ts",
  "https://example.test/",
])("opens %s directly from a connected environment", async (url) => {
  await useOpenInSystemBrowser(environmentId)(url);

  expect(resolveReachableExternalServerUrl).not.toHaveBeenCalled();
  expect(openExternal).toHaveBeenCalledExactlyOnceWith(url);
});

it("resolves a loopback web URL through its environment", async () => {
  const url = "http://localhost:3000/";
  const reachable = "http://192.168.1.25:3000/";
  resolveReachableExternalServerUrl.mockReturnValue(reachable);

  await useOpenInSystemBrowser(environmentId)(url);

  expect(resolveReachableExternalServerUrl).toHaveBeenCalledExactlyOnceWith(environmentId, url);
  expect(openExternal).toHaveBeenCalledExactlyOnceWith(reachable);
});
