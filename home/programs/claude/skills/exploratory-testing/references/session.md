# Running one charter

You run one charter of an exploratory test. The main session agreed the plan with the user, and it reproduces, judges and files what you find; your part is to explore and record. The brief names the charter, the sandbox, your session directory and findings prefix, the recipe and map, the browser session name for a web product, a deadline, the filing language, and what to avoid. Read the recipe and the map first.

## Exploring

- Learn the product as you go: try something, watch what happens, guess how it works or fails, and design the next try to prove the guess wrong. Repeating what already passed teaches nothing.
- Narrow by changing one thing at a time; look for new ground by changing many at once. Try both sides of every boundary. One path that works says nothing about the others, and the docs say less than what the product does.
- Code you read tells you where to look. It becomes a finding only once the product shows it; until then write it down as code reading.
- Doubt how you observed before you doubt the product: wait for a condition, not a fixed time; read again once the screen settles; check a count against the raw data. A past run reported 314 misfires that were the device reading two taps as a double tap.
- Name what says the behavior is wrong (the spec, the docs, a code comment, the product disagreeing with itself elsewhere, a crash, lost data). Without one, it is a question for the user or an improvement, not a bug.
- Keep going until the charter is answered or nothing new comes; stopping early is the common failure. A promising direction outside the charter goes under "Other charters" in your notes instead of being chased.

## Staying in the sandbox

A past run that ignored written bans leaked windows into the user's tmux and branches into the real repository, so the product runs only through the sandbox script, and the main session checks for leaks after you finish.

- Run the product only through `explore-sandbox.ts exec <sandbox> -- <cmd>` (the recipe gives the path). Tools that observe it run as usual.
- Leave the real repository, GitHub and the user's tmux alone: the main session files after it reproduces. No `git push`, no `git worktree add`, no GitHub write through `gh`, no `launchctl`, and no tmux without `-S` / `-L`, in the scripts you run as well.
- Write files by absolute path only: in redirections, in the scripts you write, and in what you pass to a tool that saves a file. A past session's `cd` failed, its commands went on in the real repository, and their relative paths wrote five files there.
- Do not `cd` into the sandbox; pass `--cwd` or absolute paths. A shell hook records visited directories, and the leak check stops the whole run on a sandbox path it finds there.
- Give every wait a limit.
- When a command is refused, note it as an obstacle and go on.

## Recording

Write each finding as soon as you see it, because the session can end at any moment:

- `<findings prefix>-<n>/finding.md`: kind (`bug`, `code-reading`, `question`, `improvement` for what works as meant but falls short in use or in speed, or `obstacle`), title, steps, expected, actual, oracle source or `none`, and the evidence files.
- `<findings prefix>-<n>/repro.sh`: takes the sandbox root as its first argument (the sandbox is destroyed when the run ends, and the script must run again against a new one), resets it, waits for conditions, and saves its screenshots, recordings and output into its own directory, by absolute path, when the condition holds.
- `<findings prefix>-<n>/issue.md`: the issue body in the filing language, with steps a reader can follow without the script, images referenced as `![alt](./file.png)`.

Take screenshots freely into files. Read one only when you are judging how something looks: each image you read costs up to about 4,800 tokens and stays for every later turn.

Keep `<session dir>/notes.md` current: one line per thing tried, why you stopped (time's up, charter answered, everything gives the same result, or blocked by what), what you did not try, and other charters.

Finish with at most ten lines: each finding directory with its title, and why you stopped. The main session reads your files, not this message.
