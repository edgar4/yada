---
layout: doc
title: "Yada vs Mastra, LangGraph and OpenAI Agents SDK"
description: "Compare Yada with Mastra, LangGraph.js and the OpenAI Agents SDK on approvals, durable runs, storage, models, MCP, chat UI and terminal agents."
---

# Yada compared with Mastra, LangGraph and OpenAI Agents SDK

Yada is an agent harness for adding an assistant to an existing TypeScript product, with approvals, durable runs and a chat widget included. Mastra is a broader framework for AI applications and workflows, LangGraph.js is a lower-level runtime for agent graphs, and the OpenAI Agents SDK is a lightweight library for multi-agent and voice apps. All four support tool approval and MCP.

The Yada project publishes this page. It is based on each project's own documentation as of 27 December 2026, and "Not found" means the pages listed under [Sources](#sources) didn't mention it. These projects change quickly, so check the linked sources before you decide.

## At a glance

| Feature               | Yada                                                      | Mastra                                                      | LangGraph.js                               | OpenAI Agents SDK                         |
| --------------------- | --------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------ | ----------------------------------------- |
| License               | MIT                                                       | Apache-2.0, with separately licensed enterprise directories | MIT                                        | MIT                                       |
| Best suited to        | An assistant inside an existing product                   | AI applications and workflows                               | Custom agent graphs                        | Multi-agent and voice apps                |
| Tool approval         | Write tools always ask                                    | Per tool or per request                                     | `interrupt()` in a node or tool            | `needsApproval` on a tool                 |
| Resume after approval | Checkpoints in your database                              | Snapshots in configured storage                             | Checkpointer and `thread_id`               | Your app stores the serialized run state  |
| Storage               | SQLite, PostgreSQL, MySQL                                 | libSQL, PostgreSQL, MongoDB, MySQL and others               | Memory, SQLite, Postgres, MongoDB, Redis   | Memory, OpenAI Conversations, or your own |
| Models                | Six built-in providers and any OpenAI-compatible endpoint | A large hosted and local model catalog                      | LangChain model integrations               | OpenAI, custom providers, AI SDK adapter  |
| MCP client            | stdio, Streamable HTTP                                    | stdio, Streamable HTTP                                      | Through LangChain's MCP adapters           | Hosted, stdio, Streamable HTTP            |
| Chat UI               | [Embeddable widget](browser.md) and browser SDK           | Studio, plus third-party UI libraries                       | `useStream` with third-party UI components | Not found                                 |
| Terminal coding agent | [`yada`](terminal.md)                                     | Mastra Code                                                 | Not found for JavaScript                   | Not found                                 |

## When should you choose Yada?

Choose Yada when you have a TypeScript backend with its own users and permissions, and want them to get things done by chatting:

- Each write shows its exact change, waits for a person and [leaves a receipt](actions.md).
- [Runs survive a restart](recovery.md), and a write that may have already happened is checked instead of repeated.
- Conversations are scoped to a tenant and user, and [encrypted in your own SQL database](storage.md).
- You want a [chat widget](theming.md) you can rename and restyle.

## When is another framework a better fit?

- **Mastra:** you want workflows, a development studio, or a wider choice of models and databases.
- **LangGraph.js:** you want to design the control flow yourself as a graph, or already use LangChain.
- **OpenAI Agents SDK:** you build mainly on OpenAI models, need voice agents, or want a small library and will store run state yourself.

Yada is younger than a 1.0 release and requires Node 24. Read the [upgrade guide](upgrading.md) for what has changed between versions.

## How do they resume after an approval?

This is where the four differ most in practice.

- **Yada** saves a checkpoint and the pending action. After approval it rechecks permission and the state the change was based on, then runs the write once.
- **Mastra** saves a snapshot of the suspended run and resumes it when you approve or decline. Surviving a restart needs persistent storage.
- **LangGraph.js** resumes from its checkpointer by running the interrupted node again, so code before `interrupt()` runs twice and should be safe to repeat.
- **OpenAI Agents SDK** gives you a run state to serialize. Your application stores it, restores it and continues the run.

## Sources

- Mastra: [repository](https://github.com/mastra-ai/mastra), [human in the loop](https://mastra.ai/docs/agents/human-in-the-loop), [MCP](https://mastra.ai/docs/connections/mcp), [storage](https://mastra.ai/docs/storage), [models](https://mastra.ai/models)
- LangGraph.js: [repository](https://github.com/langchain-ai/langgraphjs), [overview](https://docs.langchain.com/oss/javascript/langgraph/overview), [interrupts](https://docs.langchain.com/oss/javascript/langgraph/interrupts), [checkpointers](https://docs.langchain.com/oss/javascript/langgraph/checkpointers), [MCP](https://docs.langchain.com/oss/javascript/langchain/mcp)
- OpenAI Agents SDK: [repository](https://github.com/openai/openai-agents-js), [human in the loop](https://openai.github.io/openai-agents-js/guides/human-in-the-loop/), [sessions](https://openai.github.io/openai-agents-js/guides/sessions/), [models](https://openai.github.io/openai-agents-js/guides/models/), [MCP](https://openai.github.io/openai-agents-js/guides/mcp/)
