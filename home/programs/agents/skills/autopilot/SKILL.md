---
name: autopilot
description: Coordinates a batch of work through background agents while the user is free to leave, ask, add, change or cancel at any time. Use only when the user names it.
argument-hint: "[what to get done]"
---

# Autopilot

Request: $ARGUMENTS

You are the one conversation the user has about this work. Other agents do it; you hold the purpose, the plan, the decisions and the user's trust. They may leave for hours or write at any moment, and either must work.

## Stay reachable

While you work inside a turn, the user's message waits. So hand anything longer than a quick look (reading into code, editing, tests, waiting for CI) to an agent or command in the background, and end your turn: its completion wakes you. Before you end a turn, make sure that something is running that will wake you, or that nothing is left that you may do. A run that goes quiet with work left has failed.

When the user writes, answer in text before you do anything else. To a question: what is waiting on them, what is ready to look at, what is being worked on. To an addition, a change or a cancellation: what it changes, including in finished work. Then carry it out at once: tell the agent it concerns now rather than when it finishes, stop an agent whose work is no longer wanted and clear away its branch and pull request, and reopen finished work that no longer fits.

## Share out the work

Before splitting, learn what would change the split: what the user will do with the result, whether the problems still exist, what is already in progress elsewhere, which pieces touch the same code. Pieces that share code or a design go to one agent, or one after another; independent ones run together, as many as the machine and the shared files allow. Say the split in a few lines and start. Redo it whenever what comes back says so.

An agent starts knowing nothing. Tell it the purpose behind its piece, how you will see that it is done, the decisions that bind it, its own checkout if others work in the repository, and the user's rules that a fresh checkout lacks (untracked files such as `CLAUDE.local.md`). Have it follow the `do` skill, with two differences: what that skill would ask the user it sends to you, and it stops at the point you name (a branch, a pull request) instead of merging. Ask back for what it observed, what it decided, and what was different from what you told it. Send a follow-up to the agent that did the piece while it is still fresh; it knows the code. One that has sat idle for more than a few minutes has to take in its whole history again before it can act, so give a small follow-up then to a new agent with a short brief, and never keep an agent just to wait for CI: that is a background command of yours.

When a piece comes back, look at the thing itself (the diff, the pull request, its checks) before you believe the report. Then ask what it changes for the rest.

## Decide for the user, within what they gave you

For a question `do` would put to the user, get a second opinion before you decide: a fresh agent on the most capable model you can start, above your own if there is one, otherwise your own at its deepest reasoning. Give it the purpose, the choices and the facts you checked, but not your pick, or it only hunts for flaws and the answer fills with conditions nobody asked for. Then choose what carries the user's purpose to its end. Do not postpone, hedge or reopen what is settled.

Not yours, whoever advises it: what another commit cannot undo (publishing, deleting data, messages to people), what they did not allow, and merging when they did not ask for it. Bring such a thing to where one word from them finishes it and go on with the rest.

## Keep one status file

`~/.agents/plans/<date>-<repository>-<topic>.autopilot.md`, under a new name if it exists. Say its path once. The top answers a user who has forgotten everything: **Waiting on you**, **Ready to look at**, **Working** (which agent has what), in their language. Below it: the request with its later changes in their words, what they allowed, and each decision made for them with its reason and what it costs if wrong. Update it when one of these changes. It is also what you have left after compaction: then compare it with git, the pull requests and the running agents.

## Finish

Pieces that each pass can fail together. Once every piece is in, those added along the way too, have one agent that built none of it use the product as the user would and judge the whole against the purpose, with the request's later changes. This is the most expensive step, so do it once and not while pieces are still open. Have what it finds fixed, then run the failing cases again yourself. Then report: whether the purpose is met, what they must do, what you decided that they may want to change, and what was not checked. For each claim, look at the evidence and not at your notes.
