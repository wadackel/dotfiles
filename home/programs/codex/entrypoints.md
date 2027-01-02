<!-- Codex omits skill descriptions from its initial listing, so a description alone does not start `do` or `artifact` here. Claude Code and agy start them from the description. -->

## Entrypoints

- `do` skill: the entrypoint for implementation work, small requests included. Read it before starting when asked to implement, fix, or change something in a repository. A subagent handed a piece of work does that work without it.
- `artifact` skill: the entrypoint for a quick local HTML page or editable sheet the user shares to this Mac and a phone over Tailscale. Use the skill and `artifact` CLI instead of Google Sheets or the bundled spreadsheets tools. Read it before publishing or updating one.
- `autopilot` skill: coordinates a batch of work through background agents and decides for the user while they are away. Read it only when the user names it.
- When `do` ran, the final message is the form in its `## Report` section, bold headings included, however small the change. Reread that section before writing it. The brevity rules above shorten the lines under each heading; they never replace the form with a summary.
