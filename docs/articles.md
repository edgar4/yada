---
layout: doc
title: "Engineering articles"
description: "First-hand articles on building Yada: a real app in production, sub-agents, saved permissions, computer use, the terminal agent and its releases."
---

# Engineering articles

These articles by Edgar Alochi, who builds Yada, explain how it works and what broke along the way. They are published on [edgar.co.ke](https://edgar.co.ke/writing).

## Building Yada

- [Teaching Yada to hand work to other agents](https://edgar.co.ke/writing/teaching-yada-to-hand-work-to-other-agents) (6 December 2026): background sub-agents, separate git worktrees and three rounds of review.
- [Teaching Yada to remember: earlier sessions and saved permissions](https://edgar.co.ke/writing/teaching-yada-to-remember-earlier-sessions-and-saved-permissions) (6 December 2026): finding earlier sessions, and permission rules tied to a trusted project.
- [What it took to give Yada computer use](https://edgar.co.ke/writing/what-it-took-to-give-yada-computer-use) (29 November 2026): screenshots, clicks and recovering from an interrupted action.
- [How we built Yada's terminal coding agent](https://edgar.co.ke/writing/how-we-built-yadas-terminal-coding-agent) (29 November 2026): six coding tools, an approval flow and resumable sessions.
- [How we ship Yada as a standalone CLI](https://edgar.co.ke/writing/how-we-ship-yada-as-a-standalone-cli) (29 November 2026): five binaries, their installers and release checks.

## Running it in a real product

This series follows the agent inside [TalonHR](https://talonhr.eu), hiring software for employers and recruitment agencies. The first three parts cover an earlier harness written in Go.

- [Notes from a work in progress](https://edgar.co.ke/writing/building-an-ai-harness-around-talonhr) (11 October 2026): tool discovery, the agent loop, approvals and failure handling.
- [Making the agent actually work](https://edgar.co.ke/writing/building-an-ai-harness-around-talonhr-part-2-making-the-agent-actually-work) (18 October 2026): state, partial failures and testing.
- [From working agent to production system](https://edgar.co.ke/writing/building-an-ai-harness-around-talonhr-part-3-from-working-agent-to-production-system) (25 October 2026): observability, evals, cost budgets and safe rollouts.
- [Meet Yada, our open-source AI agent](https://edgar.co.ke/writing/building-an-ai-harness-around-talonhr-part-4-meet-yada-our-open-source-ai-agent) (1 November 2026): the standalone TypeScript project.
- [Hardening Yada](https://edgar.co.ke/writing/building-an-ai-harness-around-talonhr-part-4-hardening-yada) (8 November 2026): twelve issues from a real app and a race condition.
