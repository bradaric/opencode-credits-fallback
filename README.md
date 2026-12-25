# opencode-credits-fallback

An [OpenCode](https://opencode.ai) plugin that keeps you working when your ChatGPT subscription's **weekly quota** runs out. It moves the session to OpenAI API credits, using the same model and reasoning effort, and moves it back after the quota resets.

Eligible ChatGPT Pro and Business plans include [monthly API credits](https://help.openai.com/en/articles/20001626-api-credits-benefit-for-eligible-chatgpt-subscriptions). OpenCode does not switch to them by itself.

> **Status: early.** The fallback is covered by offline tests that replay the format of a real weekly-limit error. A real weekly limit has **not yet been observed with the plugin active**. This is an independent project. It is not built by, affiliated with or endorsed by OpenAI or the OpenCode team.

## What it does

| Event | Result |
| --- | --- |
| Weekly quota exhausted | The same turn continues on `openai-api` |
| Quota reset time passes | Returns to `openai` on your next prompt, or at a later step of a long turn |
| Rate limit, 5-hour limit, server or network error | Never uses paid credits; OpenCode handles it as usual |
| API credits exhausted | Stops with an error after one request |
| No matching model or effort on `openai-api` | Stops, as without the plugin |

## Requirements

- OpenCode 2.6.0 or later. Tested with 2.6.0, 2.6.4 and 2.6.7; 2.5.1 and earlier are not supported.
- OpenAI connected in OpenCode with one of the **Codex** sign-in methods. **Sign in with ChatGPT** reports limits differently and does not trigger the fallback.
- An OpenAI API key from the organization that holds your credits.

## Install

1. Add the plugin:

   ```sh
   opencode plugin add opencode-credits-fallback
   ```

2. Copy the `openai-api` provider from [`examples/opencode.json`](examples/opencode.json) into `providers` in `~/.config/opencode/opencode.json`. If your config has an `enabled_providers` list, add `"openai-api"` to it.

3. Reload, then store your API key in OpenCode's credential store:

   ```sh
   opencode reload
   opencode auth login openai-api --method key
   ```

   Reloading cancels permission prompts that are waiting in open sessions. Do not put the key in the config file. Avoid environment variables too: the server passes its environment to agent shell commands and local MCP servers.

4. Select an `openai-api` model with `/models` and send a short prompt to check the key. This uses a small amount of credit.

The plugin has no options. A session's model shows as `openai-api/...` while it is using credits.

### Models

The example covers `gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-5.6-sol`, `gpt-5.6-terra` and `gpt-5.6-luna`. Delete the ones you do not want to pay for, or add others in the same form. The key must be the model's ID under `openai`. Limits and prices were copied from OpenCode's catalog in December 2026 and do not update themselves.

## Do not use the Codex endpoint

The promotional credits [do not cover Codex usage through API keys](https://help.openai.com/en/articles/20001626-api-credits-benefit-for-eligible-chatgpt-subscriptions). The example therefore uses the standard Responses API at `https://api.openai.com/v1`.

**Do not add `"canonical": "openai"` to the provider.** With a Codex sign-in active, that sends your API key to `chatgpt.com/backend-api/codex`. The plugin refuses to fall back if it sees that endpoint, but it cannot stop you selecting the model yourself.

## Spending

- **There is no spending cap in the plugin.** It can use your whole API balance.
- **Before fallback:** Codex can use available ChatGPT credits after the weekly allowance runs out. The plugin does not switch while those credits cover usage. If ChatGPT's automatic reload is on, it can keep buying more and the fallback may never start.
- **After fallback:** Within the linked API organization, OpenAI uses promotional API credits before purchased API credits. With prepaid billing, no purchased API credits, and API auto-recharge off, requests should start failing when the promotional balance runs out. [The cutoff can be delayed and leave a negative balance](https://help.openai.com/en/articles/8264644-setting-up-and-managing-prepaid-api-billing).
- Moving a long session sends its full history uncached, so the first request can cost much more than later ones. Input above 272,000 tokens is billed at higher rates.
- Fallback requests send the session's history to the OpenAI API under your API organization, whose data settings then apply.

## Limitations

- The plugin recognizes one specific error: `usage_limit_reached` with a window of 10,080 minutes. If OpenAI changes it, the fallback stops working rather than spending credits.
- Astra's `persistent` variant, `-fast` models and models missing from your `openai-api` provider do not fall back.
- If the limit is hit during compaction, that compaction fails. The next prompt continues on credits.
- If your quota resets early, sessions already on credits stay there until the original reset time. Switch them back with `/models`.
- After the reset, a long-running turn can make one more API request before it returns.
- A new session started while `openai-api` is your selected model counts as your own choice and is not moved back.

## Troubleshooting

```sh
grep credits-fallback ~/.local/share/opencode/log/opencode.log
```

| Symptom | Check |
| --- | --- |
| "The usage limit has been reached" and no fallback | Look for `no openai-api equivalent` in the log. Also check that the key is stored (`opencode auth list`) and that it was not the 5-hour limit. |
| `openai-api` models are missing | Run `opencode reload`, then check `enabled_providers` and the stored key. |
| No switch at 0% quota | You may still have ChatGPT credits. |
| "credit balance is exhausted" | Your API credits are used up. Wait for the weekly reset or the next monthly grant. |
| Plugin not active | Run `opencode api get /api/plugin` and look for `opencode-credits-fallback`. |

## Remove

```sh
opencode plugin remove opencode-credits-fallback
opencode auth logout openai-api
```

Then delete the `openai-api` provider from your config and run `opencode reload`. Choose a new model in any session still on `openai-api`.

## Development

Tests need Node.js 22 or later and `opencode` on your `PATH`. There are no dependencies to install.

```sh
npm run test:offline   # full suite without network access (Linux)
npm test               # skips the endpoint test, which needs isolation
```

The tests start a private OpenCode server with its own temporary home directory and dummy keys, and send model requests to a local mock. `test:offline` also runs them in a network namespace with no route out. No real credentials or paid requests are used.

| Variable | Purpose |
| --- | --- |
| `OPENCODE_BIN` | OpenCode binary to test |
| `PLUGIN_UNDER_TEST` | Another package directory or `.js` file to test |
| `PROVIDER_CONFIG` | Config file to take the `openai-api` provider from |

## License

[MIT](LICENSE)
