{
  config,
  lib,
  pkgs,
  dotfiles,
  profile,
  ...
}:

let
  active = profile == "private";
  home = config.home.homeDirectory;
in
{
  home.file = lib.mkIf active {
    ".local/bin/artifact".source = dotfiles.linkHere ./. "cli.ts";
  };

  home.activation.buildArtifactHost = lib.mkIf active (
    lib.hm.dag.entryAfter [ "installDotfilesDeps" ] ''
      run ${pkgs.bun}/bin/bun --no-env-file --no-install --config=/dev/null \
        "${dotfiles.pathHere ./. "build.ts"}"
    ''
  );

  launchd.agents.artifact-host = {
    enable = active;
    config = {
      ProgramArguments = [
        "${pkgs.bun}/bin/bun"
        "--no-env-file"
        "--no-install"
        "--config=/dev/null"
        "${home}/dotfiles/home/programs/artifacts/host.ts"
      ];
      EnvironmentVariables = {
        HOME = home;
        PATH = "${config.home.profileDirectory}/bin:/usr/bin:/bin:/usr/sbin:/sbin";
        ARTIFACT_BASE_URL = "https://wadackels-mac-mini.tail0c0a07.ts.net:8444";
      };
      RunAtLoad = true;
      KeepAlive = true;
      ProcessType = "Background";
      StandardOutPath = "${home}/Library/Logs/artifact-host.log";
      StandardErrorPath = "${home}/Library/Logs/artifact-host.log";
    };
  };
}
