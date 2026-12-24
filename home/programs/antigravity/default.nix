{
  config,
  lib,
  pkgs,
  dotfiles,
  ...
}:

let
  home = config.home.homeDirectory;
  paneStatus = dotfiles.pathHere ./scripts "agy-pane-status.ts";
  vocab = dotfiles.pathHere ../agents/scripts "vocab.ts";
  memo = dotfiles.pathHere ./scripts "agy-memo.ts";
  hook = timeout: script: event: {
    type = "command";
    command = "${lib.escapeShellArg script} ${event}";
    inherit timeout;
  };
  handler = hook 5;
  # The pane writer can wait up to six seconds for the pane lock under
  # parallel tool calls and subagents, and five seconds already ran out
  # under load.
  paneHandler = hook 15 paneStatus;
  # agy reads tool events as matcher groups and the other events as flat lists.
  grouped = event: [
    {
      matcher = "*";
      hooks = [ (paneHandler event) ];
    }
  ];

  settings = {
    # The terminal sandbox of auto mode cannot exec anything under /nix/store
    # (the login shell included), so every command failed there and came back as
    # a prompt. always-proceed runs commands outside the sandbox without asking;
    # a PreToolUse hook that only sets BypassSandbox is treated as a deny on
    # 1.5.21, which rules out keeping auto mode's own review.
    toolPermission = "always-proceed";
    altScreenMode = "always";
    showTips = false;
    useG1Credits = true;
  };

  # Mirrors the Bash/Edit/Read deny list in ../claude/settings.json. A plain
  # command rule matches word by word: `rm -rf /opt` misses `rm -rf /opt/x`, and
  # Claude's `Bash(tmux *tmux attach*)` has no counterpart. Regex rules matched
  # some lines and missed others in probes (`rg .*X.*` missed `rg -n s X`); only
  # the `rm -rf /<dir>/.*` form was seen to match. File rules cover a directory
  # and everything under it, no globs.
  denyCommands = [
    "cargo publish"
    "deno publish"
    "npm publish"
    "pnpm publish"
    "yarn publish"
    "dd"
    "fdisk"
    "mkfs"
    "docker system prune -af"
    "git push -f origin main"
    "git push --force-with-lease origin main"
    "rm -rf /"
    "rm -rf ~"
    "rm -rf .git"
    "sudo -i"
    "sudo chmod 777"
    "sudo chown"
    "sudo dd"
    "sudo fdisk"
    "sudo mkfs"
    "sudo mount"
    "sudo rm"
    "sudo su"
    "sudo umount"
    "tmux -L default"
    "tmux attach"
    "tmux attach-session"
    "tmux kill-pane"
    "tmux kill-server"
    "tmux kill-session"
    "tmux kill-window"
    "tmux respawn-pane"
    "tmux respawn-window"
    "tmux select-layout"
    "tmux select-pane"
    "tmux select-window"
    "tmux send-keys"
    "tmux switch-client"
  ];
  denyRegex = [
    "chmod 777 /.*"
    "sudo .*passwd.*"
    "sudo .*shadow.*"
  ]
  # Claude names only parts of /Users and /var, because its auto mode classifier
  # judges the rest; agy has none, so both stay whole here and in denyWrite.
  ++ map (dir: "rm -rf /${dir}/.*") [
    ".nofollow"
    ".resolve"
    ".vol"
    "Applications"
    "Library"
    "System"
    "Users"
    "Volumes"
    "bin"
    "cores"
    "dev"
    "etc"
    "home"
    "nix"
    "opt"
    "private/etc"
    "private/var"
    "run"
    "sbin"
    "usr"
    "var"
  ];
  denyWrite = [
    "/bin"
    "/boot"
    # Claude denies only /dev/disk* and /dev/rdisk*: its Edit(//dev/**) also
    # refused `>/dev/null` in a command with another redirect outside the
    # working directory. agy's file rules take no globs, and its file tools
    # never need /dev, so the whole directory stays.
    "/dev"
    "/etc"
    "/lib64"
    "/opt"
    "/proc"
    "/sbin"
    "/sys"
    "/usr"
    "/var"
    # The whole directory: file rules take no globs, and ../ssh manages config.
    "${home}/.ssh"
    # Where the deny rules and hooks live; agy saves its own settings without
    # a tool call.
    "${home}/.gemini/antigravity-cli/settings.json"
    "${home}/.gemini/config"
  ];
  denyRead = [ "${home}/Documents/Main/05_Private" ];
  # Command rules miss a command wrapped in `bash -c`, and shell commands
  # that read 05_Private or write these paths.

  managedJson = pkgs.writeText "agy-managed-settings.json" (
    builtins.toJSON {
      inherit settings;
      deny =
        map (c: "command(${c})") denyCommands
        ++ map (r: "command(regex:${r})") denyRegex
        ++ map (p: "write_file(${p})") (denyWrite ++ denyRead)
        ++ map (p: "read_file(${p})") denyRead;
    }
  );
in
{
  home.file.".gemini/config/hooks.json".text = builtins.toJSON {
    agentower = {
      SessionStart = [ (paneHandler "SessionStart") ];
      PreInvocation = [ (paneHandler "PreInvocation") ];
      PreToolUse = grouped "PreToolUse";
      PostToolUse = grouped "PostToolUse";
      Stop = [ (paneHandler "Stop") ];
    };
    vocab.SessionStart = [ (handler vocab "hook agy") ];
    memo.Stop = [ (handler memo "Stop") ];
  };

  # Same shared instructions as ~/.codex/AGENTS.md, minus the Codex-only
  # subagent policy and the `do` entrypoint line, which agy does not need: it
  # starts the skill from its description. Inlined at build time like Codex's,
  # so editing a shared file needs a switch.
  home.file.".gemini/config/AGENTS.md".text = lib.concatMapStringsSep "\n" builtins.readFile [
    ../agents/shared/principles.md
    ../agents/shared/communication.md
    ../agents/shared/verification.md
    ../agents/shared/comment-conventions.md
    ../agents/shared/vault-policy.md
  ];

  # Fails the switch on purpose, like codexConfig: a merge that could not run
  # leaves settings.json in an unknown state.
  home.activation.agySettings = lib.hm.dag.entryAfter [ "installDotfilesDeps" ] ''
    run ${pkgs.bun}/bin/bun --no-env-file --no-install --config=/dev/null \
      "${dotfiles.pathHere ./scripts "apply-settings.ts"}" \
      ${managedJson} "$HOME/.gemini/antigravity-cli/settings.json"
  '';
}
