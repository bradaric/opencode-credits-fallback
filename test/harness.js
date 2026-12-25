// Runs a private `opencode serve` against a local mock of the subscription and API endpoints.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dirname, "..");
// A package directory, or a single .js file to load the way ~/.config/opencode/plugins does.
const PLUGIN = resolve(process.env.PLUGIN_UNDER_TEST ?? REPO);
const PROVIDER_CONFIG = resolve(process.env.PROVIDER_CONFIG ?? join(REPO, "examples/opencode.json"));

export const SUB_KEY = "dummy-subscription-key";
export const API_KEY = "dummy-api-key";
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export const ref = (model) => model && `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`;

export async function startMock() {
  const mock = {
    log: [],
    // sub/api/other: "ok" or a failure below. failures: how many requests fail.
    // tool: { when, name, arguments } calls a tool on the first step of a turn whose input contains `when`.
    reset(options = {}) {
      Object.assign(mock, { sub: "ok", api: "ok", other: "ok", resetsIn: 200_000, failures: Infinity, tool: undefined, log: [] }, options);
    },
    calls: (side) => mock.log.filter((entry) => entry.side === side),
    brief: () => mock.log.map((e) => `${e.side}:${e.transport}:${e.model}:${e.effort}:${e.result}`),
  };
  mock.reset();

  const usageLimit = (minutes) => ({
    status: 429,
    error: {
      type: "usage_limit_reached",
      message: "The usage limit has been reached",
      plan_type: "pro",
      resets_at: Math.floor(Date.now() / 1000) + mock.resetsIn,
      limit_window_minutes: minutes,
      resets_in_seconds: mock.resetsIn,
    },
  });
  const failures = {
    weekly: () => usageLimit(10080),
    fivehour: () => usageLimit(300),
    unknownwindow: () => ({ status: 429, error: { type: "usage_limit_reached", message: "The usage limit has been reached" } }),
    rate429: () => ({ status: 429, error: { type: "rate_limit_exceeded", code: "rate_limit_exceeded", message: "Rate limit reached for requests. Please try again in 1s." } }),
    e500: () => ({ status: 500, error: { type: "server_error", message: "The server had an error while processing your request" } }),
    e503: () => ({ status: 503, error: { type: "server_error", code: "server_is_overloaded", message: "Our servers are currently overloaded" } }),
    credits: () => ({ status: 429, error: { type: "insufficient_funds", code: "credit_balance_exhausted", message: "Your credit balance is exhausted." } }),
  };

  let count = 0;
  const reply = (side, model, tool) => {
    const n = ++count;
    const reasoning = { type: "reasoning", id: `rs_${n}`, summary: [], encrypted_content: `ENC-${side}` };
    const item = tool
      ? { type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: tool.name, arguments: JSON.stringify(tool.arguments), status: "completed" }
      : { type: "message", id: `msg_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: `reply-from-${side}`, annotations: [] }] };
    const response = { id: `resp_${n}`, model, output: [] };
    const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 2 }, total_tokens: 15 };
    return [
      { type: "response.created", response: { ...response, status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: reasoning },
      { type: "response.output_item.done", output_index: 0, item: reasoning },
      { type: "response.output_item.added", output_index: 1, item: tool ? { ...item, arguments: "" } : { ...item, content: [] } },
      tool
        ? { type: "response.function_call_arguments.done", item_id: item.id, output_index: 1, arguments: item.arguments }
        : { type: "response.output_text.delta", item_id: item.id, output_index: 1, content_index: 0, delta: item.content[0].text },
      { type: "response.output_item.done", output_index: 1, item },
      { type: "response.completed", response: { ...response, status: "completed", output: [reasoning, item], usage } },
    ];
  };

  const handle = (transport, req, body) => {
    const side = req.url.split("/")[1];
    const input = JSON.stringify(body.input ?? "");
    const entry = { side, transport, path: req.url, model: body.model, effort: body.reasoning?.effort, auth: req.headers.authorization, headers: Object.keys(req.headers), input };
    mock.log.push(entry);
    const tool = mock.tool && input.includes(mock.tool.when) && !input.includes("function_call_output") ? mock.tool : undefined;
    const mode = tool ? "ok" : (mock[side] ?? "ok");
    if (mode !== "ok" && mock.failures-- > 0) {
      entry.result = mode;
      return mode === "drop" ? { drop: true } : { fail: failures[mode]() };
    }
    entry.result = "ok";
    return { events: reply(side, body.model, tool) };
  };

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk)).on("end", () => {
      if (req.method !== "POST") return res.writeHead(404).end();
      const { drop, fail, events } = handle("http", req, JSON.parse(Buffer.concat(chunks).toString() || "{}"));
      if (drop) return req.socket.destroy();
      if (fail) return res.writeHead(fail.status, { "content-type": "application/json" }).end(JSON.stringify({ error: fail.error }));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    });
  });

  // Minimal WebSocket server, enough for OpenCode's Responses transport.
  server.on("upgrade", (req, socket) => {
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on("error", () => {});
    const send = (opcode, data) => {
      if (socket.destroyed) return;
      const header = data.length < 126 ? Buffer.from([0x80 | opcode, data.length]) : Buffer.from([0x80 | opcode, 126, data.length >> 8, data.length & 255]);
      socket.write(Buffer.concat([header, data])); // every mock frame is under 64 KiB
    };
    let buffer = Buffer.alloc(0);
    let parts = [];
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const final = buffer[0] & 128;
        const opcode = buffer[0] & 15;
        let length = buffer[1] & 127;
        let offset = 2;
        if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
        else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
        if (buffer.length < offset + 4 + length) return;
        const mask = buffer.subarray(offset, offset + 4);
        const data = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length)).map((byte, i) => byte ^ mask[i & 3]);
        buffer = buffer.subarray(offset + 4 + length);
        if (opcode === 8) { send(8, data); socket.end(); return; }
        if (opcode === 9) { send(10, data); continue; }
        if (opcode === 10) continue;
        parts.push(data);
        if (!final) continue;
        const { drop, fail, events } = handle("ws", req, JSON.parse(Buffer.concat(parts).toString()));
        parts = [];
        if (drop) { socket.destroy(); return; }
        // Over WebSocket the provider reports limits as a frame, without an HTTP status.
        if (fail) send(1, Buffer.from(JSON.stringify({ type: "error", error: fail.error, status_code: fail.status, headers: {} })));
        else for (const event of events) send(1, Buffer.from(JSON.stringify(event)));
      }
    });
  });

  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  mock.url = `http://127.0.0.1:${server.address().port}`;
  mock.close = () => { server.closeAllConnections(); server.close(); };
  return mock;
}

// edit(config): last-minute config changes. files: extra files written under the config directory.
export async function startOpenCode({ mock, transport = "websocket", root, edit, files = {}, auth, storeKey = true }) {
  const fresh = !root;
  root ??= mkdtempSync(join(tmpdir(), "credits-fallback-"));
  const config = join(root, "config/opencode");
  const work = join(root, "work");
  if (fresh) {
    for (const dir of [join(config, "plugins"), join(root, "data/opencode"), work]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(work, "note.txt"), "tool-output-marker\n");
    const json = JSON.parse(readFileSync(PROVIDER_CONFIG, "utf8"));
    json.providers = { "openai-api": json.providers["openai-api"] };
    delete json.mcp;
    json.agents = {
      plain: { mode: "primary", model: "openai/gpt-6.2-sol" },
      noeffort: { mode: "primary", model: "openai/gpt-6.1-terra#none" },
    };
    json.default_agent = "plain";
    if (mock) {
      json.providers.openai = { settings: { baseURL: `${mock.url}/sub/v1`, apiKey: SUB_KEY, transport } };
      json.providers["openai-api"].settings = { baseURL: `${mock.url}/api/v1` };
      json.providers.other = { package: "@opencode/ai/providers/openai/responses", settings: { baseURL: `${mock.url}/other/v1`, apiKey: "dummy" }, models: { "gpt-6.3-astra": {} } };
    }
    delete json.plugins;
    delete json.plugin;
    delete json.enabled_providers;
    if (PLUGIN.endsWith(".js")) copyFileSync(PLUGIN, join(config, "plugins/plugin-under-test.js"));
    else json.plugins = [PLUGIN];
    edit?.(json);
    writeFileSync(join(config, "opencode.json"), JSON.stringify(json, null, 2));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(config, name), text);
    if (auth) writeFileSync(join(root, "data/opencode/auth.json"), JSON.stringify(auth), { mode: 0o600 });
  }

  const child = spawn(process.env.OPENCODE_BIN ?? "opencode", ["serve", "--port", "0", "--hostname", "127.0.0.1", "--print-logs"], {
    cwd: work,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    // Nothing is inherited except PATH, so no real credential or configuration can reach the test server.
    env: { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: join(root, "state"), OPENCODE_DISABLE_AUTOUPDATE: "1" },
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
  const kill = () => { try { process.kill(-child.pid, "SIGKILL"); } catch {} };
  process.on("exit", kill);

  let password, url;
  for (let i = 0; i < 300 && !(password && url) && child.exitCode === null; i++) {
    await sleep(100);
    password = /server password (\S+)/.exec(output)?.[1];
    url = /listening on (http:\/\/[\d.:]+)/.exec(output)?.[1];
  }
  if (!password || !url) { kill(); throw new Error(`opencode did not start:\n${output.slice(-3000)}`); }

  const call = async (method, path, body, directory = work) => {
    const response = await fetch(url + path, {
      method,
      headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`, "content-type": "application/json", "x-opencode-directory": directory },
      body: body && JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${text.slice(0, 400)}`);
    return text ? JSON.parse(text) : undefined;
  };
  const models = async () => (await call("GET", "/api/model")).data;
  for (let i = 0; i < 100 && !(await models()).some((m) => m.providerID === "openai"); i++) await sleep(200);
  const integrations = async () => (await call("GET", "/api/integration")).data;
  for (let i = 0; i < 50 && !(await integrations()).some((x) => x.id === "openai-api"); i++) await sleep(200);
  if (storeKey && fresh) await call("POST", "/api/integration/openai-api/connect/key", { key: API_KEY });
  for (let i = 0; storeKey && i < 50 && !(await models()).some((m) => m.providerID === "openai-api"); i++) await sleep(200);

  const oc = {
    root, work, call, models,
    output: () => output,
    create: async (options, directory = work) => (await call("POST", "/api/session", { title: "test", location: { directory }, ...options }, directory)).data,
    model: async (id) => ref((await call("GET", `/api/session/${id}`)).data.model),
    switchModel: (id, model) => call("POST", `/api/session/${id}/model`, { model }),
    wait: (id, timeout = 60_000) => Promise.race([
      call("POST", `/api/experimental/session/${id}/wait`),
      new Promise((_, fail) => setTimeout(() => fail(new Error(`session did not finish in ${timeout} ms`)), timeout).unref()),
    ]),
    prompt: async (id, text = "hello") => { await call("POST", `/api/session/${id}/prompt`, { text }); await oc.wait(id); },
    last: async (id) => (await call("GET", `/api/session/${id}/context`)).data.filter((m) => m.type === "assistant").at(-1),
    stop: async ({ keep = false } = {}) => {
      kill();
      await sleep(300);
      if (!keep) rmSync(root, { recursive: true, force: true });
    },
  };
  return oc;
}
