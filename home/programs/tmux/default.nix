{
  config,
  lib,
  pkgs,
  dotfiles,
  ...
}:

let
  # Released tmux (3.7b) lets a repainting background pane draw over an open
  # popup's top border row, so the border blinks out and back while an agent
  # renders behind `prefix+e`. That is tmux issue 4920; 3.7 fixed most of it and
  # 3.8 finishes the job ("Fix redraw issues around ... popups ..."). Verified
  # against this exact repro: broken on 3.7b, clean on master.
  # Drop this override and go back to pkgs.tmux once nixpkgs ships 3.8.
  tmuxNext = pkgs.tmux.overrideAttrs (old: {
    version = "next-3.8";
    src = pkgs.fetchFromGitHub {
      owner = "tmux";
      repo = "tmux";
      rev = "c9ae3f6a0207444292076c9ab74054115504858f";
      hash = "sha256-KCFedowiNBICzBKBLSs5UhWvuPDl8rOfjkdLqai5mmA=";
    };
    # master's configure refuses to pick a malloc on darwin by itself.
    buildInputs = (old.buildInputs or [ ]) ++ [ pkgs.jemalloc ];
    configureFlags = (old.configureFlags or [ ]) ++ [ "--enable-jemalloc" ];
  });

  # Tells whether an agent's closing message asks the user for something
  # (shared/asks-user.ts). Trained on generated text only, so it can be public. A
  # release holds it because a commit would add over 100 MB to the history with
  # every version.
  asksModel = pkgs.fetchzip {
    name = "agentower-asks-v1";
    url = "https://github.com/wadackel/dotfiles/releases/download/agentower-asks-v1/asks.tar.gz";
    hash = "sha256-zQKltq4sghBUrlOuoYrw56YR1wFZ61gGKGoBrmO5NoY=";
  };
in
{
  home.packages = [ tmuxNext ];

  # Tmux configuration
  xdg.configFile."tmux/tmux.conf".source = dotfiles.linkHere ./. "config/tmux.conf";

  # Tmux popup configuration (symlink to ~/.tmux.popup.conf)
  home.file.".tmux.popup.conf".source = dotfiles.linkHere ./. "config/tmux.popup.conf";

  # Tmux popup session script
  home.file.".local/bin/tmux-popup-session.sh".source =
    dotfiles.linkHere ./. "scripts/popup-session.sh";

  # Agentower (prefix+e: ink + React on Bun; --snapshot without ink). The source entry, for a manual run without the compiled binary.
  home.file.".local/bin/agentower-main.ts".source =
    dotfiles.linkHere ./. "agentower/agentower-main.ts";

  # Agentower diagnostic CLI (manual: when a Claude Code pane fails to appear)
  home.file.".local/bin/agentower-doctor.ts".source =
    dotfiles.linkHere ./. "agentower/agentower-doctor.ts";

  # Dev layout script
  home.file.".local/bin/dev-layout.sh".source = dotfiles.linkHere ./. "scripts/dev-layout.sh";

  # Window names (tmux.conf's hooks and zsh's chpwd run it)
  home.file.".local/bin/tmux-window-name.ts".source = dotfiles.linkHere ./. "scripts/window-name.ts";

  # Window order (prefix+S)
  home.file.".local/bin/tmux-window-sort.ts".source = dotfiles.linkHere ./. "scripts/window-sort.ts";

  # Evaluating the React+Ink module graph dominates Agentower's startup, so it
  # is compiled ahead of time, by the script a build by hand uses too. Exit 3 is a
  # binary that did not start: the installed one stays, and stopping the whole
  # switch over it would hold back every fragment after this one.
  home.activation.compileAgentowerBin = lib.hm.dag.entryAfter [ "installDotfilesDeps" ] ''
    run ${pkgs.bun}/bin/bun --no-env-file --no-install --config=/dev/null \
      "${dotfiles.pathHere ./agentower "build.ts"}" || [ $? = 3 ]
  '';

  home.file.".local/share/agentower/asks".source = asksModel;

  # What `agentower --restore` brings back after a reboot. Saved on a timer
  # because a crash or a forced restart never reaches a shutdown hook. The job
  # gets no locale: restore.ts passes `-u` to tmux itself.
  launchd.agents.agentower-snapshot = {
    enable = true;
    config = {
      ProgramArguments = [
        "${config.home.homeDirectory}/.local/share/agentower/agentower"
        "--snapshot"
      ];
      EnvironmentVariables = {
        HOME = config.home.homeDirectory;
        PATH = "${config.home.profileDirectory}/bin:/usr/bin:/bin:/usr/sbin:/sbin";
      };
      RunAtLoad = true;
      StartInterval = 60;
      ProcessType = "Background";
      StandardOutPath = "${config.home.homeDirectory}/Library/Logs/agentower-snapshot.log";
      StandardErrorPath = "${config.home.homeDirectory}/Library/Logs/agentower-snapshot.log";
    };
  };
}
