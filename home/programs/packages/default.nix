{
  config,
  pkgs,
  ...
}:

{
  # Shell-independent CLI tools
  home.packages = with pkgs; [
    # JSON/YAML/XML Processing
    jq # JSON processor
    yq-go # YAML/JSON/XML processor (Go version)

    # Terminal Utilities
    htop # Interactive process viewer
    tree # Display directory tree structure
    procps # Process monitoring utilities (includes watch)
    ttyd # Share your terminal over the web

    # Code Analysis & Development Tools
    ast-grep # Fast and polyglot tool for code searching, linting, rewriting
    just # Handy way to save and run project-specific commands
    mo # Markdown viewer in browser
    pinact # Pin GitHub Actions versions to full commit SHAs
    rtk # CLI proxy that reduces LLM token consumption
    tokei # Fast code statistics tool
    tig # Text-mode interface for git

    # Repository Management
    ghq # Remote repository management made easy

    # Security & Certificates
    mkcert # Simple tool for making locally-trusted development certificates
    betterleaks # Secrets scanner for git repositories and files
    trufflehog # Find, verify, and analyze leaked credentials

    # Container & Cloud Tools
    colima # Container runtime (Docker alternative)
    docker-client # Docker CLI
    docker-compose # Multi-container Docker applications
    docker-buildx # Docker Buildx plugin
    dive # Docker image layer analyzer
    cloudflared # Cloudflare Tunnel client

    # Local Dev Environment
    process-compose # Process supervisor
    caddy # Reverse proxy in front of local services
    postgresql # psql client for inspecting local databases

    # Media Processing
    ffmpeg # Complete solution to record, convert and stream audio and video
    imagemagick # Image manipulation tool
    vhs # CLI tool for generating terminal GIFs
    libjpeg_turbo # JPEG image codec (provides cjpeg, djpeg)
    pngpaste # Paste PNG images from clipboard to file
    vips # Image processing library

    # Build Tools
    cmake # Cross-platform make

    # Network Tools
    curl # Get a file from an HTTP, HTTPS or FTP server
    wget # Internet file retriever

    # System Utilities
    gawk # GNU awk utility
    gnused # GNU implementation of the sed stream editor
    terminal-notifier # Send macOS notifications from the command line
    watchman # File watching service

    # AI Coding Agents
    antigravity-cli # Google Antigravity terminal agent (agy)
    ctx # Search local coding-agent session history (ctxrs/ctx)
  ];

  # Shell-independent PATH additions
  home.sessionPath = [
    "${config.home.homeDirectory}/.local/bin"
    "${config.home.homeDirectory}/.cargo/bin"
    "${config.home.homeDirectory}/.wasmtime/bin"
    "${config.home.homeDirectory}/Library/pnpm"
    "${config.home.homeDirectory}/.poetry/bin"
    "${config.home.homeDirectory}/.yarn/bin"
    "${config.home.homeDirectory}/Library/Android/sdk/platform-tools"
    "${config.home.homeDirectory}/flutter/bin"
    "${config.home.homeDirectory}/fvm/default/bin"
    "${config.home.homeDirectory}/.rbenv/bin"
    "${config.home.homeDirectory}/.pub-cache/bin"
  ];
}
