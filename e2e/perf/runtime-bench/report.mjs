import { distribution } from "./stats.mjs";

const columns = {
  m1: { controlMs: "Control (ms)", shellMs: "Control through cold shell (ms)", followupShellMs: "Immediate shell (ms)", firstPiSessionMs: "First Pi session (ms)", firstTurnMs: "First turn (ms)" },
  m2: { ackMs: "Send acknowledgement (ms)", completedMs: "Completed warm turn (ms)" },
  m3: { ackMs: "Durable thread acknowledgement (ms)" },
  m5: { firstSuccessMs: "First successful edge probe (ms)", ownerExitObservedMs: "Owner exit (ms)", recoveryMs: "Successful probe after owner exit (ms)", failures: "Failed HTTP requests", hung: "Timed-out HTTP requests", maxLatencyMs: "Slowest probe (ms)", maxSuccessfulLatencyMs: "Slowest successful probe (ms)" },
  m7: { turnWindowMs: "Turn traffic window (ms)", idleWindowMs: "Idle traffic window (ms)" },
  m8: { rollMs: "Roll duration (ms)", requests: "HTTP requests", failures: "Failed HTTP requests", hung: "Timed-out HTTP requests", maxLatencyMs: "Slowest probe (ms)", maxSuccessfulLatencyMs: "Slowest successful probe (ms)" },
  m9: { dockerStartMs: "Docker start (ms)", startupMs: "Node start to ready (ms)" },
};

function group(rows, key) {
  return Map.groupBy(rows, key);
}

export function summarize(metrics) {
  const values = {};
  const add = (metric, label, rows) => {
    if (rows.length) (values[metric] ??= {})[label] = distribution(rows);
  };
  for (const [metric, { samples }] of Object.entries(metrics)) {
    const grouped = group(samples, (row) => row.signal ?? (metric === "m9" ? row.id : ""));
    for (const [variant, rows] of grouped) {
      const prefix = variant ? `${variant}, ` : "";
      for (const [key, name] of Object.entries(columns[metric] ?? {})) {
        add(metric, prefix + name, rows.map((row) => row[key]).filter(Number.isFinite));
      }
      if (metric === "m1") {
        add(metric, "Browser navigation to chat list (ms)", rows.flatMap((row) => row.browser ? [row.browser.listMs] : []));
        add(metric, "Browser navigation to open thread (ms)", rows.flatMap((row) => row.browser ? [row.browser.threadMs] : []));
      }
      if (metric === "m5" || metric === "m8") {
        add(metric, prefix + "Longest browser socket outage (ms)", rows.flatMap((row) => row.browser ? [row.browser.maxOutageMs] : []));
      }
      if (metric === "m5") {
        add(metric, prefix + "Acknowledged writes lost", rows.flatMap((row) => row.acknowledgedLost ? [row.acknowledgedLost.length] : []));
        add(metric, prefix + "Unacknowledged writes applied", rows.flatMap((row) => row.unacknowledgedApplied ? [row.unacknowledgedApplied.length] : []));
        add(metric, prefix + "Duplicate writes", rows.map((row) => row.duplicates).filter(Number.isFinite));
      }
    }
    if (metric === "m4") {
      for (const [k, rows] of group(samples, (row) => row.k)) {
        add(metric, `K=${k}, turn (ms)`, rows.flatMap((row) => row.turnsMs));
        add(metric, `K=${k}, throughput (turns/s)`, rows.map((row) => row.turnsPerSecond));
      }
    }
    if (metric === "m6") {
      for (const [label, rows] of group(samples, (row) => `${row.node}, ${row.spaces} spaces`)) {
        add(metric, `${label} RSS (MiB)`, rows.map((row) => row.rssBytes / 2 ** 20));
      }
    }
    if (metric === "m7") {
      for (const window of ["turn", "idle"]) {
        const unit = window === "idle" ? "idle minute" : "turn";
        const normalize = (row, value) => window === "idle" ? value * 60_000 / row.idleWindowMs : value;
        const verbs = new Set(samples.flatMap((row) => Object.keys(row[window])));
        add(metric, `Total requests/${unit}`, samples.map((row) =>
          normalize(row, Object.values(row[window]).reduce((total, verb) => total + verb.requests, 0))));
        add(metric, `Total payload bytes/${unit}`, samples.map((row) =>
          normalize(row, Object.values(row[window]).reduce((total, verb) => total + verb.requestBytes + verb.responseBytes, 0))));
        for (const verb of [...verbs].sort()) {
          for (const key of ["requests", "requestBytes", "responseBytes", "httpErrors", "streamErrors"]) {
            add(metric, `${verb} ${key}/${unit}`, samples.map((row) => normalize(row, row[window][verb]?.[key] ?? 0)));
          }
        }
      }
    }
  }
  return values;
}

export function markdown(result) {
  const lines = [
    `# Runtime benchmark · ${result.label}`,
    "",
    `Runtime ${result.runtime} · ${result.mode} · ${result.requestedRuns} requested trials · ${result.startedAt}`,
    "",
    "| Metric | Measurement | Median | p95 | Min | Max | n |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  const format = (number) => Number(number.toFixed(3));
  for (const [metric, rows] of Object.entries(result.summary)) {
    for (const [name, sample] of Object.entries(rows)) {
      lines.push(`| ${metric.toUpperCase()} | ${name} | ${format(sample.median)} | ${format(sample.p95)} | ${format(sample.min)} | ${format(sample.max)} | ${sample.n} |`);
    }
  }
  lines.push("", "Raw samples, host load, build identifiers, CPU and memory settings, container and process inventory, and individual request outcomes are in `results.json`.", "");
  for (const [metric, { skipped, errors }] of Object.entries(result.metrics)) {
    if (skipped) lines.push(`- ${metric.toUpperCase()} skipped. ${skipped}.`);
    for (const { trial, variant, message } of errors) {
      lines.push(`- ${metric.toUpperCase()} trial ${trial}${variant ? ` (${variant})` : ""} failed. ${message.replace(/\s+/g, " ")}`);
    }
  }
  if (result.error) lines.push(`- Benchmark failed. ${result.error.replace(/\s+/g, " ")}`);
  if (result.cleanupError) lines.push(`- Cleanup failed. ${result.cleanupError.replace(/\s+/g, " ")}`);
  return lines.join("\n") + "\n";
}
