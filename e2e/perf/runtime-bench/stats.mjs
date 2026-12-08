export function distribution(samples) {
  if (!samples.length || samples.some((value) => !Number.isFinite(value))) {
    throw new Error("A distribution needs finite samples");
  }
  const sorted = samples.toSorted((a, b) => a - b);
  const n = sorted.length;
  const middle = Math.floor(n / 2);
  return {
    median: n % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    p95: sorted[Math.ceil(n * 0.95) - 1],
    min: sorted[0],
    max: sorted[n - 1],
    n,
  };
}
