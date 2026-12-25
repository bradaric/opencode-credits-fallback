// Moves a session from a ChatGPT subscription (openai) to API credits (openai-api) when the weekly
// subscription quota is exhausted, and back once that quota resets.
const SUBSCRIPTION = "openai";
const CREDITS = "openai-api";
const WEEK_MINUTES = 10080;
const NO_CREDITS = new Set(["credit_balance_exhausted", "insufficient_quota"]);

// error.response.body is the provider's raw JSON. Over WebSocket there is no HTTP status, so match the body.
const providerError = (error) => {
  try {
    return JSON.parse(error.response.body).error ?? {};
  } catch {
    return {};
  }
};

const log = (message) => console.warn(`[credits-fallback] ${message}`);

const setup = async (ctx) => {
  const key = (sessionID) => `reset:${sessionID}`;

  const switchTo = (sessionID, providerID, model) =>
    ctx.session.switchModel({
      sessionID,
      model: { providerID, id: model.id, ...(model.variant ? { variant: model.variant } : {}) },
    });

  // Forks and subagents of a moved session start on API credits as well, so they need its reset time.
  const inheritReset = async (sessionID, sourceID) => {
    const resetsAt = await ctx.storage.get(key(sourceID));
    if (resetsAt) await ctx.storage.set(key(sessionID), resetsAt);
    return resetsAt;
  };

  const returnAfterReset = async (sessionID) => {
    let resetsAt = await ctx.storage.get(key(sessionID));
    if (resetsAt && Date.now() < resetsAt) return;
    const { model, parentID } = await ctx.session.get({ sessionID });
    if (!resetsAt && parentID && model?.providerID === CREDITS) resetsAt = await inheritReset(sessionID, parentID);
    if (!resetsAt || Date.now() < resetsAt) return;
    // Only undo our own switch; a session the user has since moved elsewhere is left alone.
    if (model?.providerID === CREDITS) {
      await switchTo(sessionID, SUBSCRIPTION, model);
      log(`quota reset, ${sessionID} back on ${SUBSCRIPTION}/${model.id}`);
    }
    // Last, so that a failed switch is tried again instead of leaving the session on paid credits.
    await ctx.storage.remove(key(sessionID));
  };

  await ctx.session.hook("retry", async (event) => {
    const error = providerError(event.error);

    if (event.model.providerID === CREDITS) {
      // OpenCode would otherwise retry this 429 as an ordinary rate limit.
      if (NO_CREDITS.has(error.code) || NO_CREDITS.has(error.type)) event.decision = { retry: false };
      return;
    }

    if (event.model.providerID !== SUBSCRIPTION) return;
    if (error.type !== "usage_limit_reached" || error.limit_window_minutes !== WEEK_MINUTES) return;
    const resetsAt = Number(error.resets_at) * 1000;
    if (!(resetsAt > Date.now())) return;

    // Compaction retries keep the model they started with, so an already switched session must not force another.
    const session = await ctx.session.get({ sessionID: event.sessionID });
    if (session.model?.providerID === CREDITS) return;

    const { data: models } = await ctx.model.list();
    const target = models.find((m) => m.providerID === CREDITS && m.id === event.model.id);
    const variant = event.model.variant;
    // Never continue on a different model or reasoning effort than the one selected.
    if (!target || (variant && variant !== "default" && !target.variants.some((v) => v.id === variant))) {
      log(`no ${CREDITS} equivalent for ${event.model.id}#${variant ?? "default"}`);
      return;
    }
    // A provider that inherits from "openai" would send the API key to the Codex endpoint.
    const baseURL = String(target.settings?.baseURL);
    const hostname = URL.canParse(baseURL) ? new URL(baseURL).hostname : "";
    if (hostname === "chatgpt.com" || hostname === "chatgpt.com.") {
      log(`${CREDITS} points at the Codex endpoint; set settings.baseURL to https://api.openai.com/v1`);
      return;
    }

    await ctx.storage.set(key(event.sessionID), resetsAt);
    await switchTo(event.sessionID, CREDITS, event.model);
    event.decision = { retry: true, delay: 0 };
    log(
      `weekly quota exhausted, ${event.sessionID} on ${CREDITS}/${event.model.id} until ${new Date(resetsAt).toISOString()}`,
    );
  });

  await ctx.session.hook("fork", async ({ sessionID }) => {
    const { fork } = await ctx.session.get({ sessionID });
    if (fork) await inheritReset(sessionID, fork.sessionID);
  });

  // New prompts return before the request is built; long unattended turns return at their next step.
  await ctx.session.hook("prompt", (event) => returnAfterReset(event.sessionID));
  await ctx.session.hook("context", (event) => returnAfterReset(event.sessionID), { providerID: CREDITS });
};

export default { id: "opencode-credits-fallback", setup };
