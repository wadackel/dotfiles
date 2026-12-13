{
  lib,
  dotfiles,
  ...
}:

let
  paneStatus = dotfiles.pathHere ./scripts "agy-pane-status.ts";
  handler = event: {
    type = "command";
    command = "${lib.escapeShellArg paneStatus} ${event}";
    timeout = 5;
  };
  # agy reads tool events as matcher groups and the other events as flat lists.
  grouped = event: [
    {
      matcher = "*";
      hooks = [ (handler event) ];
    }
  ];
in
{
  home.file.".gemini/config/hooks.json".text = builtins.toJSON {
    agentower = {
      SessionStart = [ (handler "SessionStart") ];
      PreInvocation = [ (handler "PreInvocation") ];
      PreToolUse = grouped "PreToolUse";
      PostToolUse = grouped "PostToolUse";
      Stop = [ (handler "Stop") ];
    };
  };
}
