// Checks examples/opencode.json against OpenCode's own catalog and real endpoint URLs.
import assert from "node:assert/strict";
import { networkInterfaces } from "node:os";
import { test } from "node:test";
import { API_KEY, sleep, startMock, startOpenCode } from "./harness.js";

const offline = Object.values(networkInterfaces()).flat().every((address) => address.internal);

test("example models match the subscription's limits, prices and variants", async () => {
  const mock = await startMock();
  const oc = await startOpenCode({ mock });
  try {
    const models = await oc.models();
    const api = models.filter((m) => m.providerID === "openai-api");
    assert.ok(api.length > 0);
    for (const model of api) {
      const original = models.find((m) => m.providerID === "openai" && m.id === model.id);
      assert.ok(original, `${model.id} is not in the OpenAI catalog`);
      const facts = (m) => ({ limit: m.limit, cost: m.cost, variants: m.variants.map((v) => v.id).filter((id) => id !== "persistent") });
      assert.deepEqual(facts(model), facts(original), model.id);
    }
  } finally {
    await oc.stop();
    mock.close();
  }
});

// Uses real URLs with fake credentials, so it only runs without a network: npm run test:offline
const PROBE = `
const seen = (kind, url, get) => console.warn("[probe]" + JSON.stringify({
  kind, url, auth: get("authorization"), account: get("chatgpt-account-id"), originator: get("originator"), project: get("openai-project") }));
export default { id: "probe", setup: async (ctx) => {
  await ctx.session.hook("http.request", (e) => seen("http", e.request.url, (n) => e.request.headers.get(n) ?? undefined));
  await ctx.session.hook("experimental.ws.handshake", (e) => seen("ws", e.url, (n) => e.headers[Object.keys(e.headers).find((h) => h.toLowerCase() === n)]));
  await ctx.session.hook("retry", (e) => { e.decision = { retry: false }; });
} };`;
const login = { openai: { type: "oauth", refresh: "FAKE-REFRESH", access: "FAKE-LOGIN", expires: Date.now() + 86_400_000, accountId: "FAKE-ACCOUNT" } };

test("the ChatGPT login and the API key each go only to their own endpoint", { skip: !offline && "needs npm run test:offline" }, async () => {
  const oc = await startOpenCode({ auth: login, files: { "plugins/probe.js": PROBE } });
  try {
    await sleep(1000);
    for (const providerID of ["openai", "openai-api"]) await oc.prompt((await oc.create({ model: { providerID, id: "gpt-6.3-astra" } })).id);
    const requests = oc.output().split("\n").filter((l) => l.includes("[probe]")).map((l) => JSON.parse(/\[probe\](\{.*?\})/.exec(l)[1]));
    const api = requests.filter((r) => r.auth === `Bearer ${API_KEY}`);
    const subscription = requests.filter((r) => r.auth === "Bearer FAKE-LOGIN");
    assert.ok(api.length > 0 && subscription.length > 0, JSON.stringify(requests));
    assert.equal(api.length + subscription.length, requests.length);
    for (const r of api) assert.deepEqual(r, { kind: "http", url: "https://api.openai.com/v1/responses", auth: `Bearer ${API_KEY}` });
    for (const r of subscription) assert.equal(new URL(r.url).hostname, "chatgpt.com");
  } finally {
    await oc.stop();
  }
});

for (const hostname of ["chatgpt.com", "CHATGPT.COM", "chatgpt.com."]) {
  test(`refuses to fall back to ${hostname}`, { skip: !offline && "needs npm run test:offline" }, async () => {
    const mock = await startMock();
    mock.reset({ sub: "weekly" });
    const oc = await startOpenCode({
      mock,
      files: { "plugins/probe.js": PROBE },
      edit: (config) => { config.providers["openai-api"].settings.baseURL = `https://${hostname}/backend-api/codex`; },
    });
    try {
      const { id } = await oc.create({ model: { providerID: "openai", id: "gpt-6.3-astra", variant: "high" } });
      await oc.prompt(id);
      assert.equal(await oc.model(id), "openai/gpt-6.3-astra#high");
    } finally {
      await oc.stop();
      mock.close();
    }
  });
}

test("allows fallback when chatgpt.com appears only in the URL path", async () => {
  const mock = await startMock();
  mock.reset({ sub: "weekly" });
  const oc = await startOpenCode({ mock, edit: (config) => { config.providers["openai-api"].settings.baseURL = `${mock.url}/api/chatgpt.com/backend-api/codex`; } });
  try {
    const { id } = await oc.create({ model: { providerID: "openai", id: "gpt-6.3-astra", variant: "high" } });
    await oc.prompt(id);
    assert.equal(mock.calls("api").length, 1);
    assert.equal(await oc.model(id), "openai-api/gpt-6.3-astra#high");
  } finally {
    await oc.stop();
    mock.close();
  }
});
