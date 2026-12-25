# Your Yada agent

Set your provider, model and provider API key in `.env`, then run:

```sh
npm start
```

Open http://localhost:3000. SQLite persistence and a private storage encryption key are configured for you. Keep `.env` private and retain its encryption key with your backups. Password protection is optional: set `YADA_STARTER_PASSWORD` to enable it.

Add reusable `SKILL.md` folders under `skills/` and restart. With `anthropic`, `openai` or `gemini` and web search on (the default), the assistant gets a `research` tool: a sub-agent that searches the web and returns a report with its sources, which the chat lists under the answer. The main assistant then does not search itself. Set `YADA_LLM_SERVER_TOOLS=none` to turn both off. Add your application's typed tools in `tools.ts`; `app.ts` wires the provider, skills, tools, storage and widget together. The page script is `public/client.js`: edit it and reload, there is nothing to build. The starter is one shared workspace. Integrate your host's authentication and permissions before using it for multiple accounts.

See the [starter guide](https://yada.edgar.co.ke/starter.html) for provider, database, MCP and deployment settings, and the [skills guide](https://yada.edgar.co.ke/skills.html) for importing skills.
