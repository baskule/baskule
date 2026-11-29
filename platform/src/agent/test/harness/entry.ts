import { fakePluginVendor } from "./plugin-vendor";
export { SpaceCell } from "../../../space/index";
export { TestControlCell } from "../../../space/test/harness/control-cell";

interface Env {
  SPACE: DurableObjectNamespace;
  CONTROL: DurableObjectNamespace;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const vendor = /^\/_test\/plugin-vendor\/(alice|bob)$/.exec(url.pathname);
    if (vendor) return fakePluginVendor(req, vendor[1]!);
    const socket = /^\/s\/([A-Za-z0-9_-]{1,64})\/ws$/.exec(url.pathname);
    if (socket) {
      const headers = new Headers(req.headers);
      headers.set("x-baskule-base", `/s/${socket[1]}`);
      return env.SPACE.getByName(socket[1]!).fetch(new Request(new URL("/ws" + url.search, "http://space"), { headers }));
    }
    if (url.pathname === "/_test/plain") return new Response("native continuation completed");
    if (url.pathname === "/_test/plugins" || url.pathname === "/_test/usage" ||
        url.pathname === "/_test/usage/limits" || url.pathname.startsWith("/_test/continuation/")) {
      return env.CONTROL.getByName("control").fetch(req);
    }
    const m = /^\/(a|space)\/([A-Za-z0-9_-]{1,64})(\/.*)$/.exec(url.pathname);
    if (!m) return new Response("agent test harness\n");
    const [, kind, spaceId, rest] = m;
    const headers = new Headers(req.headers);
    headers.set("x-baskule-base", `/s/${spaceId}`);
    const path = kind === "a" ? `/_baskule/agent${rest}` : rest!;
    return env.SPACE.getByName(spaceId!).fetch(new Request(new URL(path + url.search, "http://space"), {
      method: req.method, headers, body: req.body, redirect: "manual", signal: req.signal,
    }));
  },
};
