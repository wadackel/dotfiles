{
  config,
  lib,
  dotfiles,
  ...
}:

{
  # ~/.agents/ is shared between modules: skills come from
  # home/programs/codex/default.nix, scripts from here. home.file entries are
  # per-path, so this split is intentional — merging them under one module
  # would break the other agent's publication.
  home.file.".agents/scripts".source = dotfiles.linkHere ./. "scripts";

  # In the main checkout's .git, so every worktree uses it too.
  home.file."dotfiles/.git/hooks/pre-push".source = dotfiles.linkHere ./. "scripts/pre-push.ts";

  # Codex inlines this file at build time (home/programs/codex/default.nix), so
  # it needs no published copy. opencode reads instruction files from disk by
  # path, so it gets one here — out-of-store, which keeps wording edits from
  # needing a rebuild on that side.
  home.file.".agents/vault-policy.md".source = dotfiles.linkHere ./. "shared/vault-policy.md";

  # Claude / Codex / opencode all start from a login shell, so one session
  # variable reaches all three. Per-agent config files would need three
  # injection points, and Claude's settings.json expands neither $HOME nor
  # ${HOME}.
  home.sessionVariables = {
    LLM_WIKI_VAULT_ROOT = "${config.home.homeDirectory}/Documents/Main";
  };

  # This directory is imported automatically by home/programs/default.nix.
  # Cross-agent assets live under ./skills, ./memo, and ./shared.
  # Agent-specific skill directories are still owned by each agent module, but
  # shared skill symlink publication is synchronized here.
  home.activation.syncSharedAgentSkills = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    DOTFILES="${config.home.homeDirectory}/dotfiles"
    SHARED="$DOTFILES/home/programs/agents/skills"

    if [ ! -d "$SHARED" ]; then
      echo "shared skills root is missing: $SHARED; skipping shared skill sync" >&2
    else
      for skill_file in "$SHARED"/*/SKILL.md; do
        [ -f "$skill_file" ] || continue

        name="$(/usr/bin/basename "$(/usr/bin/dirname "$skill_file")")"
        target="../../agents/skills/$name"

        for public in \
          "$DOTFILES/home/programs/claude/skills" \
          "$DOTFILES/home/programs/codex/skills"
        do
          # The artifact host skill is for OpenCode / Codex / agy; Claude Code
          # keeps its built-in artifacts.
          if [ "$public" = "$DOTFILES/home/programs/claude/skills" ] && [ "$name" = "artifact" ]; then
            continue
          fi
          if [ ! -d "$public" ]; then
            echo "public skills root is missing: $public; skipping $name" >&2
            continue
          fi

          link="$public/$name"
          if [ -L "$link" ]; then
            current="$(/usr/bin/readlink "$link")"
            if [ "$current" != "$target" ]; then
              echo "shared skill $link points to $current, expected $target; leaving unchanged" >&2
            fi
          elif [ -e "$link" ]; then
            echo "shared skill $link is shadowed by an agent-specific entry; leaving unchanged" >&2
          else
            run /bin/ln -s "$target" "$link"
          fi
        done
      done
    fi
  '';
}
