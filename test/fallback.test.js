import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { API_KEY, SUB_KEY, sleep, startMock, startOpenCode } from "./harness.js";

const ASTRA = { providerID: "openai", id: "gpt-6.3-astra", variant: "high" };
const ON_SUB = "openai/gpt-6.3-astra#high";
const ON_API = "openai-api/gpt-6.3-astra#high";

for (const transport of ["websocket", "http"]) {
  describe(`${transport} transport`, () => {
    let mock, oc;
    before(async () => {
      mock = await startMock();
      oc = await startOpenCode({ mock, transport });
    });
    after(async () => {
      await oc?.stop();
      mock?.close();
    });

    // Runs one turn against an exhausted subscription and returns the session, now on API credits.
    const exhausted = async (options = {}, model = ASTRA) => {
      mock.reset({ sub: "weekly", ...options });
      const session = await oc.create({ model });
      await oc.prompt(session.id);
      return session.id;
    };
    const untilReset = (seconds) => sleep(seconds * 1000 + 1000);

    test("uses only the subscription while quota remains", async () => {
      mock.reset();
      const { id } = await oc.create({ model: ASTRA });
      await oc.prompt(id);
      assert.deepEqual(mock.brief(), [`sub:${transport === "http" ? "http" : "ws"}:gpt-6.3-astra:high:ok`]);
      assert.equal(mock.log[0].auth, `Bearer ${SUB_KEY}`);
    });

    test("weekly exhaustion: same turn, model, effort and history on API credits, then back after the reset", async () => {
      mock.reset();
      const { id } = await oc.create({ model: ASTRA });
      await oc.prompt(id, "first-user-turn");

      mock.reset({ sub: "weekly", resetsIn: 8 });
      await oc.prompt(id, "second-user-turn");
      assert.equal(mock.calls("sub").length, 1);
      assert.equal(mock.calls("api").length, 1);
      const [request] = mock.calls("api");
      assert.equal(request.model, "gpt-6.3-astra");
      assert.equal(request.effort, "high");
      assert.equal(request.path, "/api/v1/responses");
      assert.equal(request.auth, `Bearer ${API_KEY}`);
      for (const text of ["first-user-turn", "reply-from-sub", "second-user-turn"]) assert.ok(request.input.includes(text), text);
      assert.ok(!request.input.includes("ENC-sub"), "encrypted reasoning must not cross accounts");
      assert.equal(await oc.model(id), ON_API);
      assert.ok(JSON.stringify(await oc.last(id)).includes("reply-from-api"));

      mock.reset({ sub: "weekly", resetsIn: 8 });
      await oc.prompt(id, "third-user-turn");
      assert.equal(mock.calls("sub").length, 0, "stays on credits until the reset");
      assert.equal(mock.calls("api").length, 1);

      await untilReset(8);
      mock.reset();
      await oc.prompt(id, "fourth-user-turn");
      assert.equal(mock.calls("api").length, 0);
      assert.equal(mock.calls("sub").length, 1);
      assert.equal(mock.calls("sub")[0].effort, "high");
      assert.ok(mock.calls("sub")[0].input.includes("reply-from-api"));
      assert.equal(await oc.model(id), ON_SUB);
    });

    test("exhaustion in the middle of a turn keeps the tool output", async () => {
      mock.reset({ sub: "weekly", tool: { when: "use-a-tool", name: "read", arguments: { path: "note.txt" } } });
      const { id } = await oc.create({ model: ASTRA });
      await oc.prompt(id, "use-a-tool");
      assert.deepEqual(mock.calls("sub").map((c) => c.result), ["ok", "weekly"]);
      assert.equal(mock.calls("api").length, 1);
      assert.ok(mock.calls("api")[0].input.includes("tool-output-marker"));
    });

    test("a turn that spans the reset returns at a later step", async () => {
      const id = await exhausted({ resetsIn: 6 });
      mock.reset({ tool: { when: "slow-tool", name: "shell", arguments: { command: "sleep 8" } } });
      await oc.prompt(id, "slow-tool");
      assert.equal(await oc.model(id), ON_SUB);
      assert.ok(mock.calls("api").length <= 2, JSON.stringify(mock.brief()));
    });

    test("agent models without a variant, or with #none, keep their effort", async () => {
      for (const [agent, model] of [["plain", "openai-api/gpt-6.2-sol#default"], ["noeffort", "openai-api/gpt-6.1-terra#none"]]) {
        mock.reset({ sub: "weekly" });
        const { id } = await oc.create({ agent });
        await oc.prompt(id);
        assert.equal(await oc.model(id), model);
        assert.equal(mock.calls("api")[0].effort, mock.calls("sub")[0].effort);
      }
    });

    test("eight sessions reaching the limit together each switch once", async () => {
      mock.reset({ sub: "weekly" });
      const sessions = await Promise.all(Array.from({ length: 8 }, () => oc.create({ model: ASTRA })));
      await Promise.all(sessions.map(({ id }) => oc.prompt(id)));
      assert.equal(mock.calls("sub").length, 8);
      assert.equal(mock.calls("api").length, 8);
      for (const { id } of sessions) assert.equal(await oc.model(id), ON_API);
    });

    test("simultaneous prompts right after the reset", async () => {
      const id = await exhausted({ resetsIn: 4 });
      await untilReset(4);
      mock.reset();
      await Promise.all([1, 2, 3, 4].map((n) => oc.call("POST", `/api/session/${id}/prompt`, { text: `prompt ${n}` })));
      await oc.wait(id);
      assert.equal(mock.calls("api").length, 0);
      assert.equal(await oc.model(id), ON_SUB);
    });

    test("sessions in another project directory", async () => {
      const directory = join(oc.root, "second-project");
      mkdirSync(directory);
      mock.reset({ sub: "weekly" });
      const { id } = await oc.create({ model: ASTRA }, directory);
      await oc.prompt(id);
      assert.equal(await oc.model(id), ON_API);
    });

    test("a fork made on API credits also returns after the reset", async () => {
      const id = await exhausted({ resetsIn: 5 });
      const fork = (await oc.call("POST", `/api/session/${id}/fork`, {})).data;
      assert.equal(await oc.model(fork.id), ON_API);
      await untilReset(5);
      mock.reset();
      await oc.prompt(id); // the original returns first and forgets its own reset time
      await oc.prompt(fork.id);
      assert.equal(await oc.model(fork.id), ON_SUB);
      assert.equal(mock.calls("api").length, 0);
    });

    test("a subagent started on API credits returns after the reset", async () => {
      const id = await exhausted({ resetsIn: 6 });
      mock.reset({ sub: "weekly", tool: { when: "spawn-one", name: "subagent", arguments: { agent: "general", description: "child", prompt: "child-work" } } });
      await oc.prompt(id, "spawn-one");
      const request = () => mock.calls("api").find((c) => c.input.includes("child-work") && !c.input.includes("spawn-one"));
      for (let i = 0; i < 50 && !request(); i++) await sleep(100);
      assert.ok(request(), JSON.stringify(mock.brief()));
      const child = (await oc.call("GET", `/api/session?parentID=${id}`)).data.find((s) => s.parentID === id);
      assert.equal(await oc.model(child.id), ON_API);
      await untilReset(6);
      mock.reset();
      await oc.prompt(child.id, "follow-up");
      assert.equal(await oc.model(child.id), ON_SUB);
    });

    test("compaction while exhausted neither loops nor breaks the session", async () => {
      mock.reset();
      const { id } = await oc.create({ model: ASTRA });
      for (const text of ["one", "two"]) await oc.prompt(id, `${text} ${"lorem ipsum ".repeat(4000)}`);
      mock.reset({ sub: "weekly" });
      await oc.call("POST", `/api/session/${id}/compact`, {});
      await oc.wait(id);
      assert.ok(mock.calls("sub").length <= 2, JSON.stringify(mock.brief()));
      await oc.prompt(id, "after");
      assert.ok(JSON.stringify(await oc.last(id)).includes("reply-from-api"));
    });

    test("manual choices are respected", async () => {
      mock.reset();
      const manual = await oc.create({ model: { ...ASTRA, providerID: "openai-api" } });
      await oc.prompt(manual.id);
      await oc.prompt(manual.id);
      assert.equal(mock.calls("api").length, 2, "a chosen openai-api session stays there");

      const id = await exhausted();
      mock.reset();
      await oc.switchModel(id, ASTRA); // for example after an early quota reset
      await oc.prompt(id);
      assert.deepEqual([mock.calls("sub").length, mock.calls("api").length], [1, 0]);
    });

    test("stops when the selected variant or model has no API equivalent", async () => {
      for (const model of [{ ...ASTRA, variant: "persistent" }, { providerID: "openai", id: "gpt-6-luna" }]) {
        await exhausted({}, model);
        assert.equal(mock.calls("api").length, 0);
      }
    });

    test("exhausted credits stop after one request", async () => {
      const started = Date.now();
      const id = await exhausted({ api: "credits" });
      assert.equal(mock.calls("api").length, 1);
      assert.ok(Date.now() - started < 10_000);
      assert.match((await oc.last(id)).error.message, /credit balance is exhausted/);
      mock.log = [];
      await oc.prompt(id, "again");
      assert.deepEqual([mock.calls("sub").length, mock.calls("api").length], [0, 1]);
    });

    for (const failure of ["rate429", "e500", "e503", "drop"]) {
      test(`transient ${failure} is retried on the subscription, never paid for`, async () => {
        const id = await exhausted({ sub: failure, failures: 2 });
        assert.equal(mock.calls("api").length, 0);
        assert.equal(mock.calls("sub").length, 3);
        assert.equal(await oc.model(id), ON_SUB);
        assert.ok(JSON.stringify(await oc.last(id)).includes("reply-from-sub"));
      });
    }

    for (const failure of ["fivehour", "unknownwindow"]) {
      test(`usage limit with ${failure} stops without paid requests`, async () => {
        const id = await exhausted({ sub: failure });
        assert.equal(mock.calls("api").length, 0);
        assert.equal(await oc.model(id), ON_SUB);
      });
    }

    test("another provider reporting the same error is ignored", async () => {
      mock.reset({ other: "weekly" });
      const { id } = await oc.create({ model: { providerID: "other", id: "gpt-6.3-astra" } });
      await oc.prompt(id);
      assert.equal(mock.calls("other").length, 1);
      assert.equal(mock.calls("api").length, 0);
    });

    test("no key is written to the server log", () => {
      assert.ok(!oc.output().includes(API_KEY) && !oc.output().includes(SUB_KEY));
    });

    test("a restart between limit and reset is survived", async () => {
      const id = await exhausted({ resetsIn: 12 });
      await oc.stop({ keep: true });
      await sleep(10_000);
      oc = await startOpenCode({ mock, transport, root: oc.root });
      await sleep(3000);
      mock.reset();
      await oc.prompt(id);
      assert.equal(await oc.model(id), ON_SUB);
      assert.equal(mock.calls("api").length, 0);
    });
  });
}
