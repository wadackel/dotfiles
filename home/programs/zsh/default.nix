{
  config,
  pkgs,
  lib,
  dotfiles,
  ...
}:

{
  programs.zsh = {
    enable = true;

    enableCompletion = true;

    # Auto-suggestion
    autosuggestion = {
      enable = true;
      highlight = "fg=60";
    };

    # History configuration
    history = {
      size = 1000000;
      save = 1000000;
      path = "${config.home.homeDirectory}/.zsh_history";
      ignoreAllDups = true;
      ignoreDups = true;
      expireDuplicatesFirst = true;
      extended = true;
      share = true;
      ignoreSpace = false;
    };

    # Session variables
    sessionVariables = {
      # Tool-specific settings (kept in zsh.nix for development convenience)
      ESLINT_D_LOCAL_ESLINT_ONLY = "1";
      ESLINT_USE_FLAT_CONFIG = "true";
      PRETTIERD_LOCAL_PRETTIER_ONLY = "1";

      # pnpm
      PNPM_HOME = "${config.home.homeDirectory}/Library/pnpm";

      # wasmtime
      WASMTIME_HOME = "${config.home.homeDirectory}/.wasmtime";

      # playwright mcp
      PLAYWRIGHT_MCP_ISOLATED = "false";
      PLAYWRIGHT_MCP_HEADLESS = "false";
    };

    # Shell aliases
    shellAliases = {
      # Basic file operations
      ls = "ls -G";
      ll = "ls -lF";
      la = "ls -laF";
      md = "mkdir -pv";
      cp = "cp -p";
      df = "df -h";
      rmrf = "rm -rf";

      # tmux - basic aliases
      tm = "tmux";
      tmls = "tmux ls";
      tmr = "tmux kill-session -t";
      # Note: tma, tmd are functions defined in init.zsh

      # Git log helpers
      glNoGraph = "git log --color=always --format=\"%C(auto)%h%d %s %C(black)%C(bold)%cr% C(auto)%an\" \"$@\"";

      # Android emulator
      emulator = "~/Library/Android/sdk/emulator/emulator";

      # zmv
      zmv = "noglob zmv -W";

      # Google Cloud SDK
      appserver = "${pkgs.google-cloud-sdk}/google-cloud-sdk/bin/dev_appserver.py";
    };

    # Plugins
    plugins = [
      {
        name = "zsh-defer";
        src = pkgs.zsh-defer;
        file = "share/zsh-defer/zsh-defer.plugin.zsh";
      }
    ];

    # ~/.zshrc ではなく ~/.zshenv に置く。login / 非対話を含むすべての zsh 起動で
    # 読まれるため、Claude Code をどこから起動しても継承される。
    envExtra = ''
      [[ -f "$HOME/.config/zsh/local.zsh" ]] && source "$HOME/.config/zsh/local.zsh"

      # An unmatched glob makes zsh skip the command, often with exit 0, and
      # agents write for bash, which passes the word through.
      [[ -n "$CLAUDECODE" ]] && setopt no_nomatch

      # Claude Code leaves stdin open for a command with a heredoc, so a pathless
      # rg or a bare cat waits forever. Only its own shell: a nested zsh or a
      # hook can be given real input through a socket too.
      if [[ -n "$CLAUDECODE" && "$ZSH_EXECUTION_STRING" == *shell-snapshots/* && -S /dev/fd/0 ]]; then
        exec </dev/null
      fi
    '';

    initContent = lib.mkMerge [
      # zprof profiling (set ZPROF=1 to enable)
      (lib.mkBefore ''
        if [[ -n "$ZPROF" ]]; then
          zmodload zsh/zprof
        fi
      '')

      # Homebrew PATH must be set early (mkBefore)
      (lib.mkBefore ''
        # Homebrew PATH (M1 Mac)
        if [[ -d "/opt/homebrew" ]]; then
          export PATH="/opt/homebrew/bin:''${PATH}"
          export PATH="/opt/homebrew/sbin:''${PATH}"
        fi
      '')

      # Load init.zsh from working tree (via out-of-store symlink)
      ''
        source "$HOME/.config/zsh/init.zsh"
      ''

      # zprof output (if enabled)
      ''
        if [[ -n "$ZPROF" ]]; then
          zprof 2>/dev/null | head -20 2>/dev/null || true
        fi
      ''
    ];

    # Disable other plugin managers
    antidote.enable = false;
    oh-my-zsh.enable = false;
    prezto.enable = false;
    zplug.enable = false;
  };

  # Create out-of-store symlink to init.zsh in working tree
  xdg.configFile."zsh/init.zsh".source = dotfiles.linkHere ./. "init.zsh";
}
