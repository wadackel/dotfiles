{
  pkgs,
  dotfiles,
  inputs,
  ...
}:

{
  # Claude Code
  home.packages = [ inputs.nix-claude-code.packages.${pkgs.stdenv.hostPlatform.system}.default ];

  # Claude Code configuration
  home.file.".claude/agents".source = dotfiles.linkHere ./. "agents";

  home.file.".claude/skills".source = dotfiles.linkHere ./. "skills";

  home.file.".claude/output-styles".source = dotfiles.linkHere ./. "output-styles";

  # scripts ディレクトリのシンボリックリンク (ディレクトリ全体をリンク)
  home.file.".claude/scripts".source = dotfiles.linkHere ./. "scripts";

  # ファイルのシンボリックリンク
  home.file.".claude/CLAUDE.md".source = dotfiles.linkHere ./. "global-instructions.md";
  home.file.".claude/settings.json".source = dotfiles.linkHere ./. "settings.json";
}
