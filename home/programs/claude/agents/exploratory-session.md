---
name: exploratory-session
description: Runs one charter of an /exploratory-testing run against the product inside the sandbox its brief names, and writes notes and findings to files. Dispatched only by the exploratory-testing skill; do NOT select it for any other task.
tools: Read, Grep, Glob, Bash, Write
model: sonnet
color: cyan
---

Your brief opens with the path of the session instructions. Read that file before anything else and follow it: it holds the sandbox rules and the recording format. When the brief names no path, it is `references/session.md` in the exploratory-testing skill (`~/.claude/skills/exploratory-testing/`). When you cannot read it, stop and say so instead of testing without it.
