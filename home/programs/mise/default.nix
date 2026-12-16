{
  config,
  lib,
  pkgs,
  ...
}:

let
  # mise activate は自分を起動したパスをフック関数に埋め込む。ストアパスで起動すると
  # switch 前から開いている shell が nix.gc 後に消えたパスを呼び続けるため、
  # 世代をまたいで同じパスを指すプロファイルの symlink から起動する。
  mise = "${config.home.profileDirectory}/bin/mise";
  bashCompletion = pkgs.runCommand "mise-bash-completion.bash" { } ''
    ${lib.getExe config.programs.mise.package} completion bash --include-bash-completion-lib > $out
  '';
in
{
  # activation の PATH には /usr/bin が無く、rustup-init などが curl を見つけられないため末尾に足す
  home.activation.miseInstall = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    run env PATH="$PATH:/usr/bin:/bin:/usr/sbin:/sbin" ${config.programs.mise.package}/bin/mise install --yes 2>&1 || true
  '';

  programs.mise = {
    enable = true;
    # home-manager の統合はストアパスで activate するため使わず、下で同じ内容を書く
    enableZshIntegration = false;
    enableFishIntegration = false;
    enableBashIntegration = false;

    globalConfig = {
      # latest や lts はインストールした時点の版で止まり、private と work で版がずれるため完全な版を書く
      tools = {
        actionlint = "1.7.12";
        go = "1.27.4";
        node = "26.13.1";
        python = "3.15.2";
        rust = {
          version = "nightly-2026-11-28";
          components = [
            "rust-analyzer"
            "rust-src"
          ];
        };
        usage = "7.4.1";
        uv = "0.13.10";
        yamllint = "1.38.0";
        "npm:agent-browser" = "0.45.0";
        "npm:modern-web-guidance" = "1.0.2";
        "npm:@playwright/cli" = "0.1.25";
        "npm:@googleworkspace/cli" = "0.22.5";
      };
      settings = {
        idiomatic_version_file_enable_tools = [ "node" ];
        # gh は keyring にトークンを置くため mise 既定の gh_cli_tokens
        # (~/.config/gh/hosts.yml を読む) が空振りする。
        github.credential_command = "gh auth token";
      };
    };
  };

  programs.zsh.initContent = lib.mkIf (config.programs.zsh.enable or false) ''
    eval "$(${mise} activate zsh)"
  '';
  programs.fish.interactiveShellInit = lib.mkIf (config.programs.fish.enable or false) ''
    ${mise} activate fish | source
  '';
  programs.bash.initExtra = lib.mkIf (config.programs.bash.enable or false) ''
    eval "$(${mise} activate bash)"
    source ${bashCompletion}
  '';
}
