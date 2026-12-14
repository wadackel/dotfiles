{
  lib,
  pkgs,
  dotfiles,
  profile,
  ...
}:

let
  # Each extension and the profiles whose machines get it.
  extensions = {
    copy-tab-urls = [
      "private"
      "work"
    ];
  };

  enabled = lib.attrNames (lib.filterAttrs (_: profiles: lib.elem profile profiles) extensions);
in
{
  # Built from the worktree rather than in a derivation: the type check needs
  # the node_modules that installDotfilesDeps puts there.
  home.activation.buildChromeExtensions = lib.hm.dag.entryAfter [ "installDotfilesDeps" ] ''
    run ${pkgs.bun}/bin/bun --no-env-file --no-install --config=/dev/null \
      "${dotfiles.root}/home/programs/chrome-extensions/build.ts" \
      --out "$HOME/.local/share/chrome-extensions" ${lib.escapeShellArgs enabled}
  '';
}
