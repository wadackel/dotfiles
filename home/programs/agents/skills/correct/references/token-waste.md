# Wasted Tokens in One Session

When the operator asks about the tokens an agent wasted, read one session instead of the history: the current one, or the one they name, with the subagents it started.

Count with `~/.claude/skills/correct/scripts/session-waste.ts` (`--list` shows the project's recent sessions, `--session [id]` picks one) instead of tallying the transcripts yourself, so every run measures the same way. It reads Claude Code session logs only. If you are running in Codex, say this is not supported and stop.

Look for four kinds of waste, each tied to a moment in the session and its tokens:

- **Searching**: a run of searches before the agent reached the file or fact. In a subagent whose job is searching, such as Explore, count only the searches that went in circles.
- **Large tool output**: a whole file, long test or build output, the same large output read again.
- **Missing information**: the agent asked the operator to paste or run something it could not see.
- **Instruction lines that change nothing**: lines in the instruction files the session loaded whose removal would not change what an agent does.

With one session there is no history, so treat each waste as a single-incident finding: propose its fix and let the operator decide. In a repository the operator's team owns, give each proposal both homes and whom each reaches:

- **The repository** (its agent files, scripts, settings), shared with teammates and reviewed as a pull request.
- **The operator's own config** (`CLAUDE.local.md`, `.claude/settings.local.json`, or their global agent config for a fix that spans repositories).

The operator chooses per proposal. Nothing is kept between these runs: a declined fix may be proposed again, and a fix in the operator's own files leaves no record.
