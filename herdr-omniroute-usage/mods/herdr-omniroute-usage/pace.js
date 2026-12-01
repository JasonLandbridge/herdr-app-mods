const hour = 3_600_000;
const day = 24 * hour;
const windows = new Map([
  ["session", { duration: 5 * hour, lookback: hour }],
  ["weekly", { duration: 7 * day, lookback: day }],
]);

const sampleLookback = (spec, interval) => Math.min(spec.duration, Math.max(spec.lookback, 2 * (interval ?? 0)));

export function recordPaceSample(window, fetchedAt, previous, interval) {
  const spec = windows.get(window.id);
  const at = Date.parse(fetchedAt);
  const reset = Date.parse(window.resetAt);
  if (!spec || !Number.isFinite(at) || !Number.isFinite(reset) || at < reset - spec.duration || at >= reset) return;

  const samples = Date.parse(previous?.resetAt) === reset ? previous.paceSamples : undefined;
  const latest = samples?.at(-1);
  const sample = { at, remaining: window.remaining };
  if (!latest || sample.remaining > latest.remaining || at < latest.at) return [sample];
  if (at === latest.at) return sample.remaining === latest.remaining ? samples : [sample];
  return [...samples.filter((reading) => reading.at >= at - sampleLookback(spec, interval)), sample];
}

function spendingTrend(window, account, spec, now) {
  const latest = window.paceSamples?.at(-1);
  const freshness = account.staleAfterMs ?? spec.lookback;
  if (!latest || latest.at > now || now - latest.at > freshness) return null;
  const first = window.paceSamples.find((sample) => sample.at >= now - sampleLookback(spec, account.staleAfterMs));
  if (latest.at <= first.at) return null;
  return { latest, rate: (first.remaining - latest.remaining) / (latest.at - first.at) };
}

export function quotaPace(window, account, failed, now) {
  const spec = windows.get(window.id);
  const reset = Date.parse(window.resetAt);
  const left = reset - now;
  if (!spec || !account.active || failed || account.quotaError || !(left > 0 && left <= spec.duration)) return null;

  const target = 100 * left / spec.duration;
  const trend = window.remaining > 0 ? spendingTrend(window, account, spec, now) : null;
  if (!(trend?.rate > 0)) return { target };
  const exhaustionAt = trend.latest.at + trend.latest.remaining / trend.rate;
  return { target, exhaustionAt: Math.min(exhaustionAt, reset), lastsUntilReset: exhaustionAt >= reset };
}

export function aggregateQuotaPace(entries, id, failed, now) {
  const spec = windows.get(id);
  if (!spec || failed) return null;
  let reset = Infinity;
  let remaining = 0;
  let rate = 0;
  let complete = true;
  for (const { account, window, weight } of entries) {
    if (weight === 0) continue;
    const at = Date.parse(window.resetAt);
    if (!account.active || account.quotaError || !Number.isFinite(at)) return null;
    if (at <= now) complete = false;
    else if (window.remaining > 0 && at - now > spec.duration) return null;
    reset = Math.min(reset, at);
    if (window.remaining === 0) {
      const age = now - Date.parse(account.fetchedAt);
      if (!(age >= 0 && age <= (account.staleAfterMs ?? spec.lookback))) complete = false;
      continue;
    }
    const trend = spendingTrend(window, account, spec, now);
    if (!trend) { complete = false; continue; }
    remaining += weight * (trend.latest.remaining - (now - trend.latest.at) * trend.rate);
    rate += weight * trend.rate;
  }
  if (!Number.isFinite(reset)) return null;
  const resetAt = new Date(reset).toISOString();
  if (!complete || rate <= 0) return { resetAt };
  const exhaustionAt = now + Math.max(0, remaining) / rate;
  return { resetAt, exhaustionAt: Math.min(exhaustionAt, reset), lastsUntilReset: exhaustionAt >= reset };
}
