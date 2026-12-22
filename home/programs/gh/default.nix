{
  pkgs,
  ...
}:

let
  # nixpkgs still ships 0.1.1 (NixOS/nixpkgs#571486 is open); drop this once it lands.
  gh-stack = pkgs.gh-stack.overrideAttrs (
    finalAttrs: old: {
      version = "0.2.1";

      src = pkgs.fetchFromGitHub {
        owner = "github";
        repo = "gh-stack";
        tag = "v${finalAttrs.version}";
        hash = "sha256-Mq4jAqeSHDuCiDYSa40okrq06UhC3dZGjgCXJKMbgzU=";
      };

      vendorHash = "sha256-TC1mSXYjOQo00fb2yuGdk1rl6z6rp0WT3AmzXomPzis=";

      # the go-modules derivation inherits the installAgentSkills hook but has no pname
      passthru = old.passthru // {
        overrideModAttrs = _: _: {
          dontInstallAgentSkills = true;
        };
      };

      # the git-driven test suite runs past go test's 10-minute limit in internal/modify
      doCheck = false;
    }
  );

  # nixpkgs still ships 0.2.0, whose --verify disagrees with the v0.4.0 that CI pins; bump them together.
  gh-actions-lock = pkgs.gh-actions-lock.overrideAttrs (
    finalAttrs: _: {
      version = "0.4.0";

      src = pkgs.fetchFromGitHub {
        owner = "github";
        repo = "gh-actions-lock";
        tag = "v${finalAttrs.version}";
        hash = "sha256-+J5nA1kzwmjY98u0HoJ2rsYD5hLNBhNnwmIT34Gxha4=";
      };

      vendorHash = "sha256-MS0GDAo/COikI5LwfgNPR83MhY6fAFg+Lpmzkv86X3M=";
    }
  );

  # The release binary rather than a source build: its build provenance attestation covers only the released assets.
  gh-infra = pkgs.stdenvNoCC.mkDerivation (finalAttrs: {
    pname = "gh-infra";
    version = "0.25.0";

    src = pkgs.fetchurl {
      url = "https://github.com/babarot/gh-infra/releases/download/v${finalAttrs.version}/gh-infra_darwin-arm64";
      sha256 = "f5051b4a1acab42fec634f10f31f1b25f8b191834d71926db4533f6e20b17f93";
    };

    dontUnpack = true;

    installPhase = ''
      runHook preInstall
      install -Dm755 $src $out/bin/gh-infra
      runHook postInstall
    '';

    meta.platforms = [ "aarch64-darwin" ];
  });
in
{
  programs.gh = {
    enable = true;

    extensions = [
      pkgs.gh-poi
      gh-stack
      gh-actions-lock
      gh-infra
    ];

    settings = {
      git_protocol = "ssh";
      prompt = "enabled";

      aliases = {
        co = "pr checkout";
      };
    };
  };
}
