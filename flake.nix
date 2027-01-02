{
  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixpkgs-unstable";
    parts.url = "github:hercules-ci/flake-parts";
    parts.inputs.nixpkgs-lib.follows = "nixpkgs";
    systems.url = "github:nix-systems/default";
  };

  outputs =
    inputs@{
      self,
      parts,
      systems,
      ...
    }:
    parts.lib.mkFlake { inherit inputs; } {
      systems = builtins.filter (system: system != "x86_64-darwin") (import systems);
      flake.nixosModules.default = import ./nix/module.nix { inherit self; };

      perSystem =
        { pkgs, system, ... }:
        let
          source = pkgs.lib.fileset.toSource {
            root = ./.;
            fileset = pkgs.lib.fileset.unions [
              ./package.json
              ./bun.lock
              ./tsconfig.json
              ./src
              ./locales
              ./shared
              ./web/package.json
              ./web/tsconfig.json
              ./web/vite.config.ts
              ./web/index.html
              ./web/src
              ./web/static
              ./packages/mini-app/package.json
              ./packages/mini-app/src
            ];
          };
          slusha = import ./nix/package.nix {
            inherit pkgs source;
            inherit (pkgs) bun;
            cacheHash =
              {
                aarch64-linux = "sha256-fa0XPeNnH4+CpqB+GbPGr+Qte1Crn8EMYzPChJlQc8s=";
                x86_64-linux = "sha256-rRbd6xoa3azZi5OVRWSgWPiX6Cj0BotNeR2GAHsM0IY=";
              }
              .${system};
          };
        in
        {
          packages = pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
            default = slusha.app;
            bun-cache = slusha.cache;
          };
          devShells.default = pkgs.mkShell {
            packages = with pkgs; [
              bun
              direnv
              ffmpeg
              librsvg
              git
              nix-direnv
              bore-cli
              postgresql
              sqlite
            ];
          };
        };
    };
}
