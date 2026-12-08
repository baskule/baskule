import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const installationVars = [
  "AUTH_CONFIG", "AUTH_RATE_LIMIT", "AUTH_SECRET", "PUBLIC_ORIGINS", "SETUP_TOKEN",
  "COMPUTERD_URL", "COMPUTERD_TOKEN", "BASKULE_AGENT_IDLE_S", "BASKULE_LOG_LEVEL", "OTLP_TRACES_URL",
];

export function writeWorkerdConfig(out, { component, nativeWeb } = {}) {
  const namespaces = [
    { binding: "CONTROL", className: component ? "TestControlCell" : "ControlCell", key: "baskule-control" },
    { binding: "SPACE", className: "SpaceCell", key: "baskule-space" },
  ];
  const variables = component
    ? [...installationVars, "TEST_PRODUCT_SETTINGS", "TEST_PLUGIN_ORIGIN"]
    : installationVars;
  const modules = readdirSync(join(out, "runtime")).sort()
    .filter(name => name.endsWith(".wasm"))
    .map(name => `(name = ${JSON.stringify(name)}, wasm = embed ${JSON.stringify(`runtime/${name}`)})`);
  const webServices = nativeWeb ? `
    (name = "web", worker = .web),
    (name = "assets", assets = (path = "web", config = "{\\"not_found_handling\\":\\"single-page-application\\",\\"run_worker_first\\":true}", userWorker = "web")),
` : "";
  writeFileSync(join(out, "config.capnp"), `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [${webServices}
    (name = "backend", worker = .backend),
    (name = "do-storage", disk = (path = "state", writable = true)),
    (name = "attachment-blobs", bucket = (path = "attachments", localDisk = "do-storage")),
    (name = "attachments", worker = (
      compatibilityDate = "2026-08-30",
      modules = [(name = "r2.js", bundled = "/workerd/r2.js")],
      bindings = [(name = "BLOBS", service = "attachment-blobs")],
    )),
    (name = "internet", network = (allow = ["public", "private", "local"], deny = ["169.254.0.0/16", "fe80::/10"])),
  ],
  sockets = [(name = "http", address = "127.0.0.1:47091", http = (forwardedProtoHeader = "X-Forwarded-Proto"), service = "${nativeWeb ? "web" : "backend"}")],
);

${nativeWeb ? `const web :Workerd.Worker = (
  compatibilityDate = "2026-08-30",
  modules = [(name = "index.js", esModule = embed "web-worker/index.js")],
  bindings = [
    (name = "BACKEND", service = "backend"),
    (name = "ASSETS", service = (name = "assets", entrypoint = "AssetWorker")),
  ],
);

` : ""}const backend :Workerd.Worker = (
  compatibilityDate = "2026-08-30",
  modules = [
    (name = "index.js", esModule = embed "runtime/index.js"),
    ${modules.join(",\n    ")}
  ],
  durableObjectNamespaces = [
    ${namespaces.map(({ className, key }) => `(className = "${className}", uniqueKey = "${key}", enableSql = true${className === "SpaceCell" ? ", preventEviction = true" : ""})`).join(",\n    ")}
  ],
  durableObjectStorage = (localDisk = "do-storage"),
  bindings = [
    (name = "ATTACHMENTS", r2Bucket = (name = "attachments", props = (json = "{\\"bucket\\": \\"files\\"}"))),
    ${namespaces.map(({ binding, className }) => `(name = "${binding}", durableObjectNamespace = "${className}")`).join(",\n    ")},
    ${variables.map(name => `(name = "${name}", fromEnvironment = "${name}")`).join(",\n    ")}
  ],
);
`);
}
