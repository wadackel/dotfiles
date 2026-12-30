{
  description = "Home Manager and nix-darwin configuration for multiple environments";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";
    home-manager = {
      url = "github:nix-community/home-manager";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    nix-darwin = {
      url = "github:LnL7/nix-darwin";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    treefmt-nix = {
      url = "github:numtide/treefmt-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    nix-claude-code = {
      url = "github:ryoppippi/nix-claude-code";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    mo-nix = {
      url = "github:wadackel/mo-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    mise-nix = {
      url = "github:wadackel/mise-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    codex-nix = {
      url = "github:wadackel/codex-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    ctx-nix = {
      url = "github:wadackel/ctx-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    golyze = {
      url = "github:golyze/golyze/nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      home-manager,
      nix-darwin,
      treefmt-nix,
      nix-claude-code,
      mo-nix,
      mise-nix,
      codex-nix,
      ctx-nix,
      golyze,
      ...
    }:
    let
      system = "aarch64-darwin";

      # Store root path for relative path calculation
      storeRoot = self.outPath;

      # Reconstruct inputs for passing to modules
      inputs = {
        inherit
          self
          nixpkgs
          home-manager
          nix-darwin
          treefmt-nix
          nix-claude-code
          mo-nix
          mise-nix
          codex-nix
          ctx-nix
          golyze
          ;
      };

      # treefmt 設定の評価
      treefmtEval = treefmt-nix.lib.evalModule nixpkgs.legacyPackages.${system} ./treefmt.nix;

      overlays = [
        nix-claude-code.overlays.default
        mo-nix.overlays.default
        mise-nix.overlays.default
        codex-nix.overlays.default
        ctx-nix.overlays.default
        (_final: prev: {
          golyze = golyze.packages.${system}.default;
          mvfst = prev.mvfst.overrideAttrs (old: {
            disabledTests = (old.disabledTests or [ ]) ++ [
              "QuicClientTransportAfterStartTest.RecvOneRttAck"
              "QuicServerTransportTest.ReceiveConnectionClose"
            ];
          });
          # direnv 2.37.1 の checkPhase (zsh test suite) が macOS で
          # ハングする upstream issue を回避するため doCheck を無効化。
          direnv = prev.direnv.overrideAttrs (_old: {
            doCheck = false;
          });
          # eMudhra 中間 CA の鍵漏洩 (Mozilla Bug 2083449) の修正版に上げる。
          # nixpkgs の bun が 1.4.4 以上になったら外す。
          # src は passthru.sources から決まるので、警告の言う src の上書きは要らない。
          bun = prev.bun.overrideAttrs (old: {
            __intentionallyOverridingVersion = true;
            version = "1.4.4";
            passthru = old.passthru // {
              sources.aarch64-darwin = prev.fetchurl {
                url = "https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/bun-darwin-aarch64.zip";
                hash = "sha256-wkDX8My5DCY6hJ/NsJt+5iYw2SE0jtaq/ahrnVd7xRA=";
              };
            };
          });
        })
      ];

      # Profile definitions - Single source of truth for all configurations
      profiles = {
        private = {
          username = "wadackel";
          hostname = "wadackels-Mac-mini";
        };
        work = {
          username = "tsuyoshi.wada";
          hostname = "tsuyoshiwadas-MacBook-Pro";
        };
      };

      # Helper to derive homeDir from username (macOS convention)
      mkHomeDir = username: "/Users/${username}";

      # Helper function to create home-manager configuration
      mkHome =
        {
          username,
          homeDir,
          profile,
        }:
        home-manager.lib.homeManagerConfiguration {
          pkgs = nixpkgs.legacyPackages.${system};
          extraSpecialArgs = {
            inherit
              inputs
              username
              homeDir
              storeRoot
              profile
              ;
          };
          modules = [
            ./lib/dotfiles-path.nix
            ./home/home.nix
            {
              nixpkgs.overlays = overlays;
              nixpkgs.config.allowUnfreePredicate =
                pkg:
                builtins.elem (nixpkgs.lib.getName pkg) [
                  "antigravity-cli"
                  "claude-code"
                ];
            }
          ];
        };

      # Helper function to create nix-darwin configuration
      mkDarwin =
        {
          hostname,
          username,
          homeDir,
          profile,
        }:
        nix-darwin.lib.darwinSystem {
          inherit system;
          specialArgs = {
            inherit
              username
              homeDir
              hostname
              profile
              ;
          };
          modules = [
            ./darwin/configuration.nix
            home-manager.darwinModules.home-manager
            {
              nixpkgs.overlays = overlays;
              nixpkgs.config.allowUnfreePredicate =
                pkg:
                builtins.elem (nixpkgs.lib.getName pkg) [
                  "antigravity-cli"
                  "claude-code"
                ];
              networking.hostName = hostname;
              system.primaryUser = username;
              users.users.${username} = {
                name = username;
                home = homeDir;
              };
              home-manager.useGlobalPkgs = true;
              home-manager.useUserPackages = true;
              home-manager.backupFileExtension = "backup";
              home-manager.users.${username} = {
                imports = [
                  ./lib/dotfiles-path.nix
                  ./home/home.nix
                ];
              };
              home-manager.extraSpecialArgs = {
                inherit
                  inputs
                  username
                  homeDir
                  storeRoot
                  profile
                  ;
              };
            }
          ];
        };
    in
    {
      formatter.${system} = treefmtEval.config.build.wrapper;

      # フォーマットチェック（CI用）
      checks.${system} = {
        formatting = treefmtEval.config.build.check self;
        # Overlays are not applied here, same as treefmtEval; the lint only needs bun.
        config-lint =
          let
            checkPkgs = nixpkgs.legacyPackages.${system};
          in
          checkPkgs.runCommand "config-lint" { nativeBuildInputs = [ checkPkgs.bun ]; } ''
            cd "${self}"
            export HOME=$TMPDIR BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
            bun --no-env-file --no-install --config=/dev/null \
              home/programs/agents/scripts/config-lint.ts .
            touch $out
          '';
      };

      # Home Manager configurations (standalone, optional)
      # Generated from profiles map (keys = username)
      homeConfigurations =
        let
          toHomeConfig = name: profile: {
            name = profile.username;
            value = mkHome {
              username = profile.username;
              homeDir = mkHomeDir profile.username;
              profile = name;
            };
          };
        in
        builtins.listToAttrs (
          builtins.map (name: toHomeConfig name profiles.${name}) (builtins.attrNames profiles)
        );

      # nix-darwin configurations (includes home-manager)
      # Generated from profiles map
      darwinConfigurations = builtins.mapAttrs (
        name: profile:
        mkDarwin {
          hostname = profile.hostname;
          username = profile.username;
          homeDir = mkHomeDir profile.username;
          profile = name;
        }
      ) profiles;
    };
}
