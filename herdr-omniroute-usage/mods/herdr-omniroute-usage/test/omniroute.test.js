import { test } from "node:test";
import assert from "node:assert/strict";
import { loadUsage, quotaSummaryEntries, redeemCredit, summarize, summarizeBalances, summarizeCodexFooter, testConnection } from "../omniroute.js";
import { aggregateQuotaPace, quotaPace } from "../pace.js";

const config = { url: "http://localhost:3456", token: "secret" };
function mockFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => handler(String(url), options);
  return () => { globalThis.fetch = original; };
}
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

test("read tokens monitor quota but cannot enable redemption", async () => {
  const restore = mockFetch(() => json({ authenticated: true, viaAccessToken: true, scope: "read" }));
  try {
    assert.equal((await testConnection(config)).scope, "read");
    await assert.rejects(testConnection({ ...config, redemptionEnabled: true }), /write-scoped/);
  } finally { restore(); }
});

test("a non-credit provider remains in the configured inventory", async () => {
  const restore = mockFetch((url) => url.includes("/api/providers") ? json({ connections: [{ id: "api", provider: "openrouter", name: "API" }] }) : json({ caches: { api: { quotas: { balance: { usedPercentage: null, remainingPercentage: null } } } } }));
  try {
    const [provider] = await loadUsage(config);
    assert.equal(provider.accounts[0].id, "api");
    assert.equal(provider.accounts[0].credits.length, 0);
    assert.equal(provider.accounts[0].windows.length, 0);
  } finally { restore(); }
});
test("parses OmniRoute wallet credits without treating unlimited quotas as wallet balances", async () => {
  const restore = mockFetch((url) => url.includes("/api/providers")
    ? json({ connections: [
      { id: "usd", provider: "deepseek", name: "DeepSeek USD" },
      { id: "cny", provider: "deepseek", name: "DeepSeek CNY" },
      { id: "free", provider: "deepseek", name: "Unlimited" },
      { id: "unknown", provider: "openrouter", name: "No wallet" },
    ] })
    : json({ caches: {
      usd: { quotas: { credits_usd: { remaining: 12.5, remainingPercentage: 100, unlimited: true }, credits_cny: { remaining: 3, unlimited: true } } },
      cny: { quotas: { credits_usd: { remaining: 7, unlimited: true }, credits_cny: { remaining: 0, unlimited: true } } },
      free: { quotas: { requests: { usedPercentage: 0, remainingPercentage: 100 } } },
      unknown: { quotas: { credits_usd: {} } },
    } }));
  try {
    const providers = await loadUsage(config);
    const deepseek = providers.find((provider) => provider.id === "deepseek");
    assert.deepEqual(deepseek.accounts.map(({ balances }) => balances), [
      [{ currency: "USD", amount: 12.5 }, { currency: "CNY", amount: 3 }],
      [{ currency: "USD", amount: 7 }, { currency: "CNY", amount: 0 }],
      [],
    ]);
    assert.deepEqual(deepseek.accounts.map(({ windows }) => windows.map(({ id }) => id)), [[], [], ["requests"]]);
    assert.deepEqual(summarizeBalances(deepseek.accounts), [
      { currency: "USD", amount: 19.5 },
      { currency: "CNY", amount: 3 },
    ]);
    assert.deepEqual(summarizeBalances([{ balances: [{ currency: "USD", amount: 0 }, { currency: "CNY" }] }]), [
      { currency: "USD", amount: 0 },
    ]);
  } finally { restore(); }
});


test("preserves configured accounts and separates quota failures from credit-list failures", async () => {
  const restore = mockFetch((url) => {
    if (url.includes("/api/providers")) return json({ connections: [
      { id: "c1", provider: "codex", name: "Codex" },
      { id: "c2", provider: "claude", name: "Claude" },
      { id: "g1", provider: "grok-cli", name: "Grok" },
    ] });
    if (url.includes("provider-limits")) return json({ caches: { c1: { quotas: { session: { usedPercentage: 25, resetAt: "tomorrow" } } }, c2: { message: "Provider limits unavailable", quotas: null } } });
    if (url.includes("connectionId=c1")) return json({ credits: [{ selectionToken: "opaque", expiresAt: "soon" }], availableCount: 1 });
    if (url.includes("connectionId=c2")) return json({ error: "private upstream detail" }, 502);
    return json({ credits: [], availableCount: 0 });
  });
  try {
    const data = await loadUsage(config);
    assert.deepEqual(data.map((p) => p.id), ["codex", "claude", "grok-cli"]);
    assert.deepEqual(data[0].accounts[0].windows, [{ id: "session", label: "session", remaining: 75, resetAt: "tomorrow" }]);
    assert.deepEqual(data[0].accounts[0].credits, [{ selectionToken: "opaque", expiresAt: "soon" }]);
    assert.equal(data[1].accounts[0].quotaError, "OmniRoute reported a quota refresh failure.");
    assert.equal(data[1].accounts[0].creditError, "OmniRoute request failed (HTTP 502).");
    assert.equal(data[2].accounts[0].quotaError, undefined);
    assert.deepEqual(data[2].accounts[0].windows, []);
  } finally { restore(); }
});

test("a provider-list failure stops the load; a limits endpoint failure still preserves accounts", async () => {
  let restore = mockFetch((url) => url.includes("/api/providers") ? json({ error: "private" }, 403) : json({}));
  try { await assert.rejects(loadUsage(config), /OmniRoute access denied/); } finally { restore(); }
  const providers = { connections: [{ id: "a", provider: "codex" }] };
  const fetchedAt = "2026-11-24T08:00:00Z";
  restore = mockFetch((url) => url.includes("/api/providers") ? json(providers) : url.includes("provider-limits") ? json({ intervalMinutes: 70, caches: { a: { fetchedAt, quotas: { session: { usedPercentage: 25 } } } } }) : json({ credits: [] }));
  let previous;
  try { previous = await loadUsage(config); } finally { restore(); }
  restore = mockFetch((url) => url.includes("/api/providers") ? json(providers) : url.includes("provider-limits") ? json({}, 503) : json({ credits: [] }));
  try {
    const [account] = (await loadUsage(config, previous))[0].accounts;
    assert.equal(account.id, "a");
    assert.equal(account.quotaError, "OmniRoute request failed (HTTP 503).");
    assert.equal(account.fetchedAt, fetchedAt);
    assert.equal(account.staleAfterMs, 70 * 60_000);
    assert.equal(account.windows[0].remaining, 75);
    assert.equal(account.creditError, undefined);
  } finally { restore(); }
});

test("rejects remote plaintext and URL credentials before sending a token", async () => {
  const restore = mockFetch(() => assert.fail("must not dispatch"));
  try {
    await assert.rejects(testConnection({ ...config, url: "http://example.com" }), /HTTPS is required/);
    await assert.rejects(testConnection({ ...config, url: "https://user:pass@example.com" }), /valid OmniRoute URL/);
  } finally { restore(); }
});

test("redeems only the exact selected token with a supplied idempotency key", async () => {
  const load = mockFetch((url) => url.includes("/api/providers") ? json({ connections: [{ id: "a", provider: "codex" }] }) : url.includes("provider-limits") ? json({ caches: {} }) : json({ credits: [] }));
  try { await loadUsage(config); } finally { load(); }
  const restore = mockFetch((url, options) => {
    assert.equal(url, `${config.url}/api/usage/codex-reset-credit`);
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), { connectionId: "a", idempotencyKey: "uuid", creditId: "exact-token" });
    return json({ ok: true, outcome: "reset" });
  });
  try {
    await assert.rejects(redeemCredit(config, "a", "exact-token", "uuid"), /Enable Codex redemption/);
    const enabled = { ...config, redemptionEnabled: true };
    assert.equal((await redeemCredit(enabled, "a", "exact-token", "uuid")).ok, true);
    await assert.rejects(redeemCredit(enabled, "not-codex", "token", "uuid"), /only be redeemed for Codex/);
  } finally { restore(); }
});

test("averages windows per account and accounts equally; missing Mixed window stays unknown", () => {
  assert.equal(summarize([
    { windows: [{ id: "session", remaining: 80 }, { id: "weekly", remaining: 40 }] },
    { windows: [{ id: "session", remaining: 20 }, { id: "weekly", remaining: 60 }] },
  ], ["session", "weekly"]), 50);
  assert.equal(summarize([{ windows: [{ id: "session", remaining: 80 }] }, { windows: [] }], "session"), null);
  assert.equal(summarize([{ windows: [{ id: "session", remaining: 80 }] }], ["session", "weekly"]), null);
});

test("Codex Mixed uses counter-based quota and excludes the disabled account from the footer", async () => {
  const restore = mockFetch((url) => {
    if (url.includes("/api/providers")) return json({ connections: [
      { id: "working", provider: "codex", isActive: true, providerSpecificData: { workspacePlanType: "plus" } },
      { id: "disabled", provider: "codex", isActive: false },
      { id: "weekly-only", provider: "codex", isActive: true, providerSpecificData: { workspacePlanType: "plus" } },
    ] });
    if (url.includes("provider-limits")) return json({ caches: {
      working: { quotas: { session: { total: 100, used: 25, remaining: null }, weekly: { total: 100, used: 75, remaining: null } } },
      disabled: { quotas: { weekly: { total: 100, used: 100, remaining: null } } },
      "weekly-only": { quotas: { weekly: { total: 100, used: 1 } } },
    } });
    return json({ credits: [] });
  });
  try {
    const [{ accounts }] = await loadUsage(config);
    assert.deepEqual(accounts.map(({ id, active }) => [id, active]), [["working", true], ["disabled", false], ["weekly-only", true]]);
    assert.deepEqual(summarizeCodexFooter(accounts, ["session", "weekly"]), { value: 68.5, reporting: 1, total: 2 });
    assert.equal(accounts[1].windows[0].remaining, 0);
    assert.deepEqual(summarizeCodexFooter(accounts, ["session"]), { value: 75, reporting: 1, total: 2 });
    assert.deepEqual(summarizeCodexFooter(accounts, ["weekly"]), { value: 62, reporting: 2, total: 2 });
    assert.deepEqual(summarizeCodexFooter(accounts, ["unreported"]), { value: null, reporting: 0, total: 2 });
  } finally { restore(); }
});

test("an exhausted weekly Codex allowance makes its unusable 5-hour quota zero", async () => {
  const restore = mockFetch(url => url.includes("/api/providers")
    ? json({ connections: [{ id: "account", provider: "codex", isActive: true, providerSpecificData: { workspacePlanType: "plus" } }] })
    : url.includes("provider-limits")
      ? json({ caches: { account: { quotas: {
        session: { remainingPercentage: 75 },
        weekly: { remainingPercentage: 0 },
      } } } })
      : json({ credits: [] }));
  try {
    const [{ accounts: [account] }] = await loadUsage(config);
    assert.equal(account.windows.find(window => window.id === "session").remaining, 0);
    assert.equal(account.windows.find(window => window.id === "session").reportedRemaining, 75);
    assert.equal(account.windows.find(window => window.id === "weekly").remaining, 0);
    assert.deepEqual(summarizeCodexFooter([account], ["session"]), { value: 0, reporting: 1, total: 1 });
    assert.deepEqual(summarizeCodexFooter([account], ["weekly"]), { value: 0, reporting: 0, total: 1 });
    assert.deepEqual(summarizeCodexFooter([account], ["session", "weekly"]), { value: 0, reporting: 0, total: 1 });
  } finally { restore(); }
});

test("weekly weighted and Mixed summaries omit exhausted weekly capacity but keep session availability", () => {
  const accounts = [
    { id: "exhausted", provider: "codex", active: true, plan: "plus", windows: [{ id: "session", remaining: 75 }, { id: "weekly", remaining: 0 }] },
    { id: "usable", provider: "codex", active: true, plan: "plus", windows: [{ id: "session", remaining: 40 }, { id: "weekly", remaining: 50 }] },
    { id: "exhausted-pro", provider: "codex", active: true, plan: "prolite", windows: [{ id: "weekly", remaining: 0 }] },
    { id: "usable-pro", provider: "codex", active: true, plan: "prolite", windows: [{ id: "weekly", remaining: 80 }] },
  ];
  assert.deepEqual(summarizeCodexFooter(accounts, ["session"]), { value: 20, reporting: 2, total: 4 });
  assert.deepEqual(summarizeCodexFooter(accounts, ["weekly"]), { value: 75, reporting: 2, total: 4 });
  assert.deepEqual(summarizeCodexFooter(accounts, ["session", "weekly"]), { value: 47.5, reporting: 2, total: 4 });
  const unknown = { active: true, plan: "plus", windows: [] };
  assert.deepEqual(summarizeCodexFooter([accounts[0], unknown], ["weekly"]), { value: null, reporting: 0, total: 2 });
});

test("missing, inactive, and nonzero weekly windows do not disable 5-hour quota", () => {
  const accounts = [
    { id: "missing", provider: "codex", active: true, plan: "plus", windows: [{ id: "session", remaining: 60 }] },
    { id: "inactive", provider: "codex", active: false, plan: "plus", windows: [{ id: "session", remaining: 80 }, { id: "weekly", remaining: 0 }] },
    { id: "available", provider: "codex", active: true, plan: "plus", windows: [{ id: "session", remaining: 40 }, { id: "weekly", remaining: 0.01 }] },
  ];
  assert.deepEqual(summarizeCodexFooter(accounts, ["session"]), { value: 50, reporting: 2, total: 2 });
});

test("Codex weekly totals weight the Pro Lite account even without a session window", async () => {
  const plans = ["plus", "plus", "plus", "prolite"];
  const weekly = [7, 86, 100, 92];
  const restore = mockFetch((url) => {
    if (url.includes("/api/providers")) return json({ connections: plans.map((plan, id) => ({
      id: String(id), provider: "codex", isActive: true, providerSpecificData: { workspacePlanType: plan },
    })) });
    if (url.includes("provider-limits")) return json({ caches: Object.fromEntries(weekly.map((remainingPercentage, id) => [id, { quotas: {
      weekly: { remainingPercentage, total: 100 },
      ...(id < 3 ? { session: { remainingPercentage: 100 } } : {}),
    } }])) });
    return json({ credits: [] });
  });
  try {
    const [{ accounts }] = await loadUsage(config);
    assert.deepEqual(summarizeCodexFooter(accounts, ["weekly"]), { value: 81.625, reporting: 4, total: 4 });
    assert.deepEqual(summarizeCodexFooter(accounts, ["session", "weekly"]), { value: 90.8125, reporting: 3, total: 4 });
  } finally { restore(); }
});
test("weekly weights use a 5:1 Pro Lite-to-Plus allowance ratio", () => {
  const accounts = [
    { id: "plus-low", active: true, plan: "plus", windows: [{ id: "weekly", remaining: 1 }] },
    { id: "plus-mid", active: true, plan: "plus", windows: [{ id: "weekly", remaining: 54 }] },
    { id: "plus-high", active: true, plan: "plus", windows: [{ id: "weekly", remaining: 82 }] },
    { id: "pro-lite", active: true, plan: "prolite", windows: [{ id: "weekly", remaining: 83 }] },
  ];
  assert.deepEqual(summarizeCodexFooter(accounts, ["weekly"]), { value: 69, reporting: 4, total: 4 });
  assert.notEqual(summarizeCodexFooter(accounts, ["weekly"]).value, 66,
    "the weighted total is (1 + 54 + 82 + 5×83) / 8 = 69% before display rounding");
});

test("unmapped Codex plans do not silently count as 1×", () => {
  const accounts = [
    { id: "plus", active: true, plan: "plus", windows: [{ id: "session", remaining: 100 }, { id: "weekly", remaining: 80 }] },
    { id: "custom", active: true, plan: "new-tier", windows: [{ id: "session", remaining: 50 }, { id: "weekly", remaining: 20 }] },
  ];
  assert.deepEqual(summarizeCodexFooter(accounts, ["weekly"]), { value: 80, reporting: 1, total: 2 });
  assert.deepEqual(summarizeCodexFooter(accounts.slice(1), ["weekly"]), { value: null, reporting: 0, total: 1 });
});

test("account forecasts use independent 5-hour and weekly reset clocks", async () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  const hour = 3_600_000;
  const iso = (at) => new Date(at).toISOString();
  let fetchedAt = now - hour / 2;
  let sessionReset = now + 2 * hour;
  let session = 80;
  let weekly = 61;
  const restore = mockFetch(url => url.includes("/api/providers")
    ? json({ connections: [{ id: "a", provider: "codex" }] })
    : url.includes("provider-limits") ? json({ intervalMinutes: 45, caches: { a: {
      fetchedAt: iso(fetchedAt), quotas: {
        session: { resetAt: iso(sessionReset), remainingPercentage: session },
        weekly: { resetAt: iso(now + 4 * 24 * hour), remainingPercentage: weekly },
      },
    } } }) : json({ credits: [] }));
  try {
    let data;
    const refresh = async () => { data = await loadUsage(config, data); };
    const pace = (id, at = now, failed = false) => {
      const [account] = data[0].accounts;
      return quotaPace(account.windows.find(window => window.id === id), account, failed, at);
    };
    await refresh();
    await refresh(); // Re-reading the same cache entry cannot create spend history.
    assert.deepEqual(pace("session"), { target: 40 });
    assert.equal(Math.round(pace("weekly").target), 57);

    fetchedAt = now;
    session = 30;
    weekly = 60;
    await refresh();
    assert.deepEqual(pace("session"), { target: 40, exhaustionAt: now + 18 * 60_000, lastsUntilReset: false });
    assert.equal(pace("session", now + 46 * 60_000).exhaustionAt, undefined);
    assert.equal(pace("session", now, true), null);
    assert.equal(pace("session", sessionReset), null);
    assert.equal(pace("weekly").exhaustionAt, now + 30 * hour);

    fetchedAt = now + 10 * 60_000;
    session = 90; // Replenishment without a reported reset change breaks the trend.
    await refresh();
    assert.equal(pace("session", fetchedAt).exhaustionAt, undefined);
    fetchedAt = now + 20 * 60_000;
    session = 89;
    await refresh();
    assert.equal(pace("session", fetchedAt).lastsUntilReset, true);

    fetchedAt = now + 2.5 * hour;
    sessionReset = fetchedAt + 5 * hour;
    session = 75;
    await refresh();
    assert.deepEqual(pace("session", fetchedAt), { target: 100 });
  } finally { restore(); }
});

test("5-hour quota can forecast from OmniRoute's 70-minute cache cadence", async () => {
  const minute = 60_000;
  const now = Date.parse("2026-12-01T12:00:00Z");
  const resetAt = new Date(now + 2 * 60 * minute).toISOString();
  let fetchedAt = now - 70 * minute;
  let remainingPercentage = 90;
  const restore = mockFetch(url => url.includes("/api/providers")
    ? json({ connections: [{ id: "a", provider: "codex" }] })
    : url.includes("provider-limits") ? json({ intervalMinutes: 70, caches: { a: {
      fetchedAt: new Date(fetchedAt).toISOString(), quotas: { session: { resetAt, remainingPercentage } },
    } } }) : json({ credits: [] }));
  try {
    const previous = await loadUsage(config);
    fetchedAt = now;
    remainingPercentage = 20;
    const [{ accounts: [account] }] = await loadUsage(config, previous);
    const [window] = account.windows;
    assert.equal(quotaPace(window, account, false, now + 5 * minute).exhaustionAt, now + 20 * minute);
    assert.equal(quotaPace(window, account, false, now + 71 * minute).exhaustionAt, undefined);
  } finally { restore(); }
});

test("aggregate runout uses remaining capacity and spend weighted by plan", () => {
  const now = Date.parse("2026-12-01T12:00:00Z");
  const minute = 60_000;
  const iso = at => new Date(at).toISOString();
  const window = (id, reset, remaining, before) => ({ id, resetAt: iso(now + reset * minute), remaining,
    paceSamples: [{ at: now - 20 * minute, remaining: before }, { at: now, remaining }] });
  const plus = { active: true, plan: "plus", windows: [window("weekly", 120, 20, 40), window("session", 60, 30, 50)] };
  const pro = { active: true, plan: "prolite", windows: [window("weekly", 180, 90, 90), window("session", 30, 5, 95)] };
  const exhausted = { active: true, plan: "plus", windows: [window("weekly", 15, 0, 0)] };
  const forecast = id => aggregateQuotaPace(quotaSummaryEntries([plus, pro, exhausted], id, true), id, false, now);
  assert.deepEqual(forecast("weekly"), { resetAt: iso(now + 120 * minute), exhaustionAt: now + 120 * minute, lastsUntilReset: true });
  assert.deepEqual(forecast("session"), { resetAt: iso(now + 60 * minute), exhaustionAt: now + 30 * minute, lastsUntilReset: false });
  pro.windows[0] = window("weekly", 180, 20, 60);
  assert.equal(forecast("weekly").exhaustionAt, now + 120 * minute / 11);
  pro.windows[0].paceSamples.shift();
  assert.deepEqual(forecast("weekly"), { resetAt: iso(now + 120 * minute) });
  const next = now + 61 * minute;
  assert.deepEqual(aggregateQuotaPace(quotaSummaryEntries([plus], "session", true), "session", false, next),
    { resetAt: iso(now + 60 * minute) });
});

test("account refresh fetches just that account live before reading the cache", async () => {
  const id = "account 1";
  const quotas = { weekly: { remainingPercentage: 42 } };
  let live = false;
  const restore = mockFetch((url, options) => {
    if (url.endsWith("/api/providers")) return json({ connections: [{ id, provider: "gemini" }] });
    if (url.endsWith("/api/usage/account%201")) {
      assert.equal(options.cache, "no-store");
      live = true;
      return json({ quotas });
    }
    assert.ok(url.endsWith("/api/usage/provider-limits"));
    assert.equal(options.method, undefined);
    return json({ caches: { [id]: { quotas: live ? quotas : { weekly: { remainingPercentage: 80 } } } } });
  });
  try {
    const previous = await loadUsage(config);
    assert.equal(previous[0].accounts[0].windows[0].remaining, 80);
    const refreshed = await loadUsage(config, previous, { accountId: id });
    assert.equal(refreshed[0].accounts[0].windows[0].remaining, 42);
  } finally { restore(); }
});

test("bulk refresh uses the sync response and surfaces authorization and account failures", async () => {
  let denied = true;
  const restore = mockFetch((url, options) => {
    if (url.endsWith("/api/providers")) return json({ connections: ["a", "b"].map(id => ({ id, provider: "gemini" })) });
    assert.ok(url.endsWith("/api/usage/provider-limits"));
    assert.equal(options.method, "POST");
    if (denied) return json({}, 403);
    return json({ succeeded: 1, failed: 1, errors: { b: "private detail" }, caches: {
      a: { quotas: { weekly: { remainingPercentage: 42 } } },
      b: { quotas: { weekly: { remainingPercentage: 63 } } },
    } });
  });
  try {
    await assert.rejects(loadUsage(config, [], { force: true }), /write-scoped/);
    denied = false;
    const [{ accounts }] = await loadUsage(config, [], { force: true });
    assert.equal(accounts[0].windows[0].remaining, 42);
    assert.equal(accounts[1].windows[0].remaining, 63);
    assert.equal(accounts[1].quotaError, "OmniRoute did not refresh this account’s quota.");
  } finally { restore(); }
});

test("a stale live account response is not presented as a successful refresh", async () => {
  const restore = mockFetch(url => {
    assert.ok(url.endsWith("/api/usage/a"));
    return json({ _stale: true, quotas: { weekly: { remainingPercentage: 42 } } });
  });
  try {
    await assert.rejects(loadUsage(config, [], { accountId: "a" }), /could not refresh this account/);
  } finally { restore(); }
});
