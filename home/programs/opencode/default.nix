{ dotfiles, ... }:
{
  programs.opencode = {
    enable = true;
  };

  home.file.".config/opencode/opencode.json".source = dotfiles.linkHere ./. "opencode.json";
  home.file.".config/opencode/cli.json".source = dotfiles.linkHere ./. "cli.json";
  # v2 discovers local plugins under ~/.config/opencode/plugins/<name>/.
  # index.ts runs in the shared server (vocab digest, memo worker) and tui.ts
  # runs in each pane's TUI process (tmux @pane_* options). Imports resolve from
  # the files' real path, so the shared helpers need no published copy.
  home.file.".config/opencode/plugins/agentower".source = dotfiles.linkHere ./. "plugin";
}
