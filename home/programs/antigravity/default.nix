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

  # agy's deny rules are derived from Claude's, so a rule added there cannot be
  # forgotten here. A command rule, regex or not, is matched word by word against
  # the start of the command: `rm -rf ~` misses `rm -rf ~/x`, and `.*` never
  # crosses a space. Both miss a command wrapped in `bash -c`. File rules cover a
  # directory and everything under it, no globs. Probed on agy 1.5.29.
  noCounterpart =
    rule: throw "antigravity: no agy rule is as strict as Claude's ${rule}; teach fromClaude its form";
  toRegex = pattern: builtins.replaceStrings [ "\\*" ] [ ".*" ] (lib.escapeRegex pattern);
  commandRules =
    rule: pattern:
    let
      plain = lib.removeSuffix " *" pattern;
      anyWord = builtins.match "([^* ]+) \\*([^*]*[^* :])\\*" pattern;
      # Claude's `*` crosses spaces and agy's does not, so one is taken only at the
      # end of the last word, or as a whole directory of a path.
      withinWords =
        builtins.match "[^*]*[^* :]\\*" (builtins.replaceStrings [ "/*/" ] [ "/x/" ] pattern) != null;
    in
    if !lib.hasInfix "*" plain then
      [ "command(${plain})" ]
    # Reaches the ninth word after the command; no form covers every position, or
    # two words inside one quoted argument.
    else if anyWord != null then
      map (
        n:
        "command(regex:${lib.escapeRegex (lib.head anyWord)} ${lib.concatStrings (lib.replicate n ".* ")}.*${lib.escapeRegex (lib.last anyWord)}.*)"
      ) (lib.range 0 8)
    else if withinWords then
      [ "command(regex:${toRegex pattern})" ]
    else
      noCounterpart rule;
  # The directory that holds everything the pattern names.
  directoryOf =
    rule: pattern:
    let
      path =
        if lib.hasPrefix "//" pattern then
          lib.removePrefix "/" pattern
        else if lib.hasPrefix "~/" pattern then
          home + lib.removePrefix "~" pattern
        else
          noCounterpart rule;
      literal = lib.head (lib.splitString "*" path);
      directory = if lib.hasSuffix "/" literal then lib.removeSuffix "/" literal else dirOf literal;
    in
    # Claude reads these patterns as gitignore does, agy reads them literally.
    if builtins.match ".*[?[].*" path != null then
      noCounterpart rule
    else if !lib.hasInfix "*" path then
      path
    else if
      lib.elem directory [
        ""
        "/"
        home
      ]
    then
      noCounterpart rule
    else
      directory;
  fromClaude =
    rule:
    let
      parts = builtins.match "([A-Za-z]+)\\((.*)\\)" rule;
      tool = lib.head parts;
      pattern = lib.last parts;
    in
    if parts != null && tool == "Bash" then
      commandRules rule pattern
    else if parts != null && tool == "Edit" then
      [ "write_file(${directoryOf rule pattern})" ]
    else if parts != null && tool == "Read" then
      [ "read_file(${directoryOf rule pattern})" ]
    else
      noCounterpart rule;
  claudeDeny = (lib.importJSON ../claude/settings.json).permissions.deny;

  # Claude names only parts of /Users and /var, because its auto mode classifier
  # judges the rest. agy has none, so for it both are denied whole.
  agyOnlyDeny =
    map (dir: "command(regex:rm -rf /${dir}/.*)") [
      "Users"
      "private/var"
      "var"
    ]
    ++ [
      "write_file(/var)"
      # Where the deny rules and hooks live; agy saves its own settings without
      # a tool call.
      "write_file(${home}/.gemini/antigravity-cli/settings.json)"
      "write_file(${home}/.gemini/config)"
    ];

  managedJson = pkgs.writeText "agy-managed-settings.json" (
    builtins.toJSON {
      inherit settings;
      deny = lib.unique (lib.concatMap fromClaude claudeDeny ++ agyOnlyDeny);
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

  # The shared artifact skill is published globally for agy only; Claude keeps
  # its built-in artifacts.
  home.file.".gemini/config/skills/artifact".source =
    config.lib.file.mkOutOfStoreSymlink "${home}/dotfiles/home/programs/agents/skills/artifact";

  # Fails the switch on purpose, like codexConfig: a merge that could not run
  # leaves settings.json in an unknown state.
  home.activation.agySettings = lib.hm.dag.entryAfter [ "installDotfilesDeps" ] ''
    run ${pkgs.bun}/bin/bun --no-env-file --no-install --config=/dev/null \
      "${dotfiles.pathHere ./scripts "apply-settings.ts"}" \
      ${managedJson} "$HOME/.gemini/antigravity-cli/settings.json"
  '';
}
