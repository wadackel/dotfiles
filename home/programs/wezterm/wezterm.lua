local wezterm = require("wezterm")

local MO_BIN = "/etc/profiles/per-user/" .. (os.getenv("USER") or "") .. "/bin/mo"
local TMUX_BIN = "/etc/profiles/per-user/" .. (os.getenv("USER") or "") .. "/bin/tmux"
local GIT_BIN = "/etc/profiles/per-user/" .. (os.getenv("USER") or "") .. "/bin/git"

-- gsub は置換回数も返すので括弧で 1 つにする。table.insert などの引数に置くと余計な引数になる
local function trim(value)
  return ((value or ""):gsub("^%s+", ""):gsub("%s+$", ""))
end

local function path_exists(path)
  local success = wezterm.run_child_process({ "/bin/test", "-e", path })
  return success
end

local function tmux(args)
  local command = { TMUX_BIN }
  for _, arg in ipairs(args) do
    table.insert(command, arg)
  end
  local success, stdout = wezterm.run_child_process(command)
  if not success then
    return nil
  end
  return stdout
end

-- WezTerm から見た tmux クライアントのペインの cwd はクライアントを起動した場所のままなので、
-- クライアントが表示しているウィンドウを tmux に聞く。クライアントはペインの tty で特定する。
-- tty が一致しないペイン（Agentower のサイドバーなど）は、クライアントが 1 つだけならそれを使う
local function tmux_client_window(pane)
  local tty = pane and pane:get_tty_name()
  local windows = {}
  for line in (tmux({ "list-clients", "-F", "#{client_tty}\t#{window_id}" }) or ""):gmatch("[^\r\n]+") do
    local client_tty, window = line:match("^(.-)\t(.+)$")
    if client_tty then
      if tty ~= nil and client_tty == tty then
        return trim(window), true
      end
      table.insert(windows, trim(window))
    end
  end
  if #windows == 1 then
    return windows[1], false
  end
  return nil, false
end

-- ウィンドウ内の全ペインが同じディレクトリにいるときだけ、そのディレクトリを返す
local function window_shared_cwd(window)
  if window == nil or window == "" then
    return nil
  end

  local shared_cwd
  for cwd in (tmux({ "list-panes", "-t", window, "-F", "#{pane_current_path}" }) or ""):gmatch("[^\r\n]+") do
    cwd = trim(cwd)
    if cwd == "" or cwd:sub(1, 1) ~= "/" then
      return nil
    end
    if shared_cwd == nil then
      shared_cwd = cwd
    elseif shared_cwd ~= cwd then
      return nil
    end
  end

  return shared_cwd
end

local function pane_cwd(pane)
  local cwd = pane:get_current_working_dir()
  if not cwd then
    return nil
  end
  -- 新しい WezTerm は Url userdata の file_path を返す。空文字の場合に備え string fallback も保持
  local cwd_path = (cwd.file_path and cwd.file_path ~= "") and cwd.file_path or tostring(cwd):gsub("^file://[^/]*", "")
  if cwd_path == "" then
    return nil
  end
  return cwd_path
end

local function log_mo_error(message)
  message = (message or ""):gsub("^%s+", ""):gsub("%s+$", "")
  if message == "" then
    message = "unknown error"
  end
  if message:match("^mo:") then
    wezterm.log_error(message)
  else
    wezterm.log_error("mo: " .. message)
  end
end

local function is_mo_file_url(url)
  if type(url) ~= "string" then
    return false
  end

  local authority = url:match("^https?://([^/?#]+)")
  local query = url:match("^https?://[^/?#]+[^?#]*%?([^#]*)")
  local is_loopback = authority ~= nil
    and (
      authority:match("^localhost:%d+$") ~= nil
      or authority:match("^127%.0%.0%.1:%d+$") ~= nil
      or authority:match("^%[::1%]:%d+$") ~= nil
    )

  if not is_loopback or query == nil then
    return false
  end
  for param in query:gmatch("[^&]+") do
    if param:match("^file=[0-9a-fA-F]+$") then
      return true
    end
  end
  return false
end

local function resolve_target(pane, raw_target)
  local target = raw_target

  local relative_target = nil
  if target:sub(1, 1) ~= "/" and target:sub(1, 2) ~= "~/" then
    relative_target = target
  end

  if target:sub(1, 2) == "~/" then
    target = (os.getenv("HOME") or "") .. target:sub(2)
  end

  if target:sub(1, 1) ~= "/" then
    local cwd_path = pane_cwd(pane)
    if cwd_path then
      target = cwd_path:gsub("/$", "") .. "/" .. target
    end
  end

  if relative_target and not path_exists(target) then
    local cwd = window_shared_cwd((tmux_client_window(pane)))
    if cwd then
      target = cwd:gsub("/$", "") .. "/" .. relative_target
    end
  end

  -- 制御バイト混入を拒否（OSC 8 / passthrough 経由で与えられた攻撃ペイロードを弾く）
  if target:find("[%z\1-\31\127]") then
    return nil, relative_target, "control bytes in target"
  end

  -- 絶対パスでない場合は `./` 接頭辞で先頭の `-` を中和する
  if target:sub(1, 1) ~= "/" then
    target = "./" .. target
  end

  return target, relative_target, nil
end

wezterm.on("gui-startup", function()
  local _, _, window = wezterm.mux.spawn_window({})
  local w = window:gui_window()
  w:maximize()
end)

-- Agentower サイドバー: tmux の外で --sidebar を動かすので、tmux のウィンドウを切り替えても残る
local AGENTOWER_SIDEBAR_COLS = 48

-- 実行ファイル名だけでは足りない。agentower --restore から起動した tmux のペインも、--dashboard のペインも名前は同じ
local function is_agentower_sidebar(pane)
  local info = pane:get_foreground_process_info()
  if info == nil or not (info.executable or ""):match("/agentower$") then
    return false
  end
  for _, arg in ipairs(info.argv or {}) do
    if arg == "--sidebar" then
      return true
    end
  end
  return false
end

local function focus_other_pane(pane)
  for _, p in ipairs(pane:tab():panes()) do
    if p:pane_id() ~= pane:pane_id() then
      p:activate()
      return
    end
  end
end

local function find_agentower_sidebar(tab)
  for _, p in ipairs(tab:panes()) do
    if is_agentower_sidebar(p) then
      return p
    end
  end
  return nil
end

local function tab_is_zoomed(tab)
  for _, info in ipairs(tab:panes_with_info()) do
    if info.is_zoomed then
      return true
    end
  end
  return false
end

-- サイドバーの区画ごとの幅。cols は守る幅、seen_* は前回見たときのタブとサイドバーの幅。
-- wezterm.GLOBAL に置くのは、設定の再読み込みでこのファイルの表が作り直されても覚えた幅を残すため
local function sidebar_widths()
  if wezterm.GLOBAL.agentower_sidebar_widths == nil then
    wezterm.GLOBAL.agentower_sidebar_widths = {}
  end
  return wezterm.GLOBAL.agentower_sidebar_widths
end

local function remember_new_sidebar(sidebar)
  sidebar_widths()[tostring(sidebar:pane_id())] = { cols = AGENTOWER_SIDEBAR_COLS, seen_tab = 0, seen_cols = 0 }
end

-- 毎秒呼ばれるので、覚えている区画を先に探し、プロセスを調べるのはそれが無いときだけ
local function sidebar_with_width(tab)
  local panes = tab:panes()
  if #panes < 2 then
    return nil
  end
  local widths = sidebar_widths()
  for _, p in ipairs(panes) do
    local width = widths[tostring(p:pane_id())]
    if width ~= nil then
      return p, width
    end
  end
  local sidebar = find_agentower_sidebar(tab)
  if sidebar == nil then
    return nil
  end
  remember_new_sidebar(sidebar)
  return sidebar, widths[tostring(sidebar:pane_id())]
end

-- WezTerm はウィンドウの幅の増減を左右の区画に配るので、そのたびに覚えている幅へ戻す。
-- ウィンドウの幅が前回と同じなのにサイドバーの幅だけ変わっていれば、境目のドラッグとみなしてその幅を覚える
local holding_sidebar_width = false

local function hold_sidebar_width(window, tab)
  -- window-resized と update-status は perform_action の完了を待つ間に入れ替わって動く。
  -- 両方が同じ古い幅から差分を足すと二重に動くので、直している間に来た呼び出しは捨てる
  if holding_sidebar_width then
    return
  end
  local sidebar, width = sidebar_with_width(tab)
  if sidebar == nil then
    return
  end
  if tab_is_zoomed(tab) then
    -- 出し直したときに配り直された幅を、ドラッグと取り違えないため
    width.seen_tab = 0
    return
  end
  local tab_cols = tab:get_size().cols
  local cols = sidebar:get_dimensions().cols
  if tab_cols == width.seen_tab then
    if cols ~= width.seen_cols then
      width.cols = cols
    end
  elseif cols ~= width.cols then
    -- AdjustPaneSize は渡したペインではなく前面のペインから境目を探す。
    -- 区画はサイドバーと tmux 側の 2 つだけなので、どちらが前面でも同じ境目が動く
    local delta = width.cols - cols
    holding_sidebar_width = true
    local ok, err = pcall(function()
      window:perform_action(
        wezterm.action.AdjustPaneSize({ delta > 0 and "Right" or "Left", math.abs(delta) }),
        sidebar
      )
    end)
    holding_sidebar_width = false
    if not ok then
      wezterm.log_error("agentower sidebar: " .. tostring(err))
      return
    end
    cols = sidebar:get_dimensions().cols
  end
  width.seen_tab = tab_cols
  width.seen_cols = cols
end

wezterm.on("window-resized", function(window, _pane)
  hold_sidebar_width(window, window:active_tab())
end)

-- 境目のドラッグを知らせるイベントは無い。update-status はドラッグや画面の更新のおよそ 1 秒後に起きる
wezterm.on("update-status", function(window, _pane)
  hold_sidebar_width(window, window:active_tab())
end)

local function open_agentower_sidebar(pane)
  local sidebar = pane:split({
    direction = "Left",
    top_level = true,
    size = AGENTOWER_SIDEBAR_COLS,
    args = {
      "/bin/zsh",
      "-c",
      'exec env -u TMUX -u TMUX_PANE "$HOME/.local/share/agentower/agentower" --sidebar 2>>"$HOME/Library/Logs/agentower-dashboard.log"',
    },
    -- 追従する tmux クライアントを tty で教える。tmux に最後に使われたクライアントを聞くと、別のウィンドウの tmux を指すことがある
    set_environment_variables = { AGENTOWER_CLIENT_TTY = pane:get_tty_name() },
  })
  remember_new_sidebar(sidebar)
end

-- Cmd+E: 表示と非表示。閉じずに tmux 側をズームして隠すので、出し直したときも一覧の状態はそのまま
local function toggle_agentower_sidebar(window, pane)
  local tab = pane:tab()
  local sidebar = find_agentower_sidebar(tab)
  if sidebar == nil then
    open_agentower_sidebar(pane)
    pane:activate()
  elseif tab_is_zoomed(tab) then
    tab:set_zoomed(false)
    hold_sidebar_width(window, tab)
  else
    -- ズームは前面のペインに掛かるので、サイドバーにいるときは tmux 側へ移ってから掛ける
    if sidebar:pane_id() == pane:pane_id() then
      focus_other_pane(sidebar)
    end
    tab:set_zoomed(true)
  end
end

-- Cmd+Shift+E: サイドバーと tmux 側の間でフォーカスを移す。無ければ開き、隠れていれば出してから移る
local function focus_agentower_sidebar(window, pane)
  local tab = pane:tab()
  local sidebar = find_agentower_sidebar(tab)
  if sidebar == nil then
    open_agentower_sidebar(pane)
  elseif tab_is_zoomed(tab) then
    tab:set_zoomed(false)
    hold_sidebar_width(window, tab)
    sidebar:activate()
  elseif sidebar:pane_id() == pane:pane_id() then
    focus_other_pane(sidebar)
  else
    sidebar:activate()
  end
end

-- Cmd+] / Cmd+[: tmux.conf の User0 / User1 に当たるキー列を tmux へ送り、Agentower の一覧の次 / 前のエージェントへ移る。
-- ここで agentower を直接呼ばずに tmux を通すのは、popup の表示中に捨てることと、押しっぱなしで 1 回ずつ進むことを tmux が受け持つため
local function step_agentower(sequence)
  return function(window, pane)
    local target = pane
    if is_agentower_sidebar(pane) then
      for _, p in ipairs(pane:tab():panes()) do
        if p:pane_id() ~= pane:pane_id() then
          target = p
          break
        end
      end
    end
    -- tmux のクライアントでないペインに送ると、シェルにキー列がそのまま入る
    local tty = target:get_tty_name()
    if tty == nil then
      return
    end
    local is_client = false
    for client_tty in (tmux({ "list-clients", "-F", "#{client_tty}" }) or ""):gmatch("[^\r\n]+") do
      if client_tty == tty then
        is_client = true
        break
      end
    end
    if not is_client then
      return
    end
    window:perform_action(wezterm.action.SendString(sequence), target)
    if target:pane_id() ~= pane:pane_id() then
      target:activate()
    end
  end
end

wezterm.on("user-var-changed", function(_window, pane, name, _value)
  if name == "agentower_jumped" then
    focus_other_pane(pane)
  end
end)

wezterm.on("window-config-reloaded", function(window)
  window:toast_notification("wezterm", "Configuration reloaded!", nil, 4000)
end)

-- git が受け付ける github.com の remote URL から owner/repo を取り出す。github.com 以外は nil
local function parse_github_remote(url)
  local path = url:match("^git@github%.com:(.+)$")
    or url:match("^ssh://git@github%.com/(.+)$")
    or url:match("^https://github%.com/(.+)$")
    or url:match("^https://[^@/]+@github%.com/(.+)$")
  if path == nil then
    return nil
  end
  path = path:gsub("/$", "")
  path = path:gsub("%.git$", "")
  local owner, repo = path:match("^([%w_.-]+)/([%w_.-]+)$")
  if owner == nil then
    return nil
  end
  return owner .. "/" .. repo
end

-- 裸の #123 が指すリポジトリ。fork から出した PR は upstream 側で番号が振られるので upstream を先に見る。
-- Agentower の issueSlugFromConfig（pr_status.ts）と同じ規則
local function github_issue_slug(dir)
  local in_repo = wezterm.run_child_process({ GIT_BIN, "-C", dir, "rev-parse", "--git-dir" })
  if not in_repo then
    return nil, dir .. " is not a git repository"
  end
  for _, remote in ipairs({ "upstream", "origin" }) do
    local success, stdout = wezterm.run_child_process({ GIT_BIN, "-C", dir, "remote", "get-url", remote })
    local slug = success and parse_github_remote(trim(stdout)) or nil
    if slug then
      return slug
    end
  end
  return nil, dir .. " has no github.com remote (upstream or origin)"
end

-- 裸の #123 をクリックしたペインのディレクトリ。tmux の中なら、そのクライアントが表示しているウィンドウのもの
local function issue_ref_dir(pane)
  -- サイドバーの #N は Agentower がリポジトリ付きのリンクを埋め込む。ここに来るのはリポジトリの無い行の #N で、
  -- サイドバー自身のディレクトリで開くと別のリポジトリになる
  if is_agentower_sidebar(pane) then
    return nil, "no repository for this #N in Agentower"
  end
  local window, is_client = tmux_client_window(pane)
  if is_client then
    local cwd = window_shared_cwd(window)
    if cwd == nil then
      return nil, "the panes in this tmux window are in different directories"
    end
    return cwd
  end
  local cwd = pane_cwd(pane)
  if cwd == nil then
    return nil, "no working directory for this pane"
  end
  return cwd
end

-- 開けない理由はクリックした tmux クライアントのステータス行に出す。WezTerm の toast は macOS で WezTerm の通知を
-- 許可していないと何も表示されないので、tmux の外のペインでだけ使う。サイドバーでは隣の tmux 側に出す
local function show_issue_ref_error(window, pane, message)
  local target = pane
  if is_agentower_sidebar(pane) then
    for _, p in ipairs(pane:tab():panes()) do
      if p:pane_id() ~= pane:pane_id() then
        target = p
        break
      end
    end
  end
  local _, is_client = tmux_client_window(target)
  if is_client then
    -- -l: メッセージを tmux の書式として展開しない（#3 などの # を文字のまま出す）
    tmux({ "display-message", "-c", target:get_tty_name(), "-d", "4000", "-l", message })
    return
  end
  window:toast_notification("wezterm", message, nil, 4000)
end

local function open_issue_ref(window, pane, number)
  local dir, err = issue_ref_dir(pane)
  local slug
  if dir then
    slug, err = github_issue_slug(dir)
  end
  if slug == nil then
    show_issue_ref_error(window, pane, "Cannot open #" .. number .. ": " .. err)
    return
  end
  -- PR の番号でも GitHub が /issues/N から /pull/N へ転送する
  wezterm.open_with("https://github.com/" .. slug .. "/issues/" .. number)
end

wezterm.on("open-uri", function(window, pane, uri)
  local issue_number = uri:match("^ghref:(%d+)$")
  if issue_number then
    open_issue_ref(window, pane, issue_number)
    return false
  end

  local mo_target = uri:match("^mo:(.+)$")
  if mo_target then
    -- mo: 固有: 末尾の `:line[:col]` ジャンプ指示を除去してからパス解決
    mo_target = mo_target:gsub(":%d+:%d+$", ""):gsub(":%d+$", "")

    local target, _relative_target, err = resolve_target(pane, mo_target)
    if err then
      return false
    end

    -- `--` 区切りで mo の引数パーサが target を以降の値として確実に扱うようにする
    local success, stdout, stderr = wezterm.run_child_process({ MO_BIN, "--json", "--no-open", "--", target })
    if not success then
      log_mo_error(stderr ~= "" and stderr or stdout)
      return false
    end

    local ok, data = pcall(wezterm.json_parse, stdout)
    if not ok or type(data) ~= "table" then
      log_mo_error("failed to parse open result")
      return false
    end

    local files = data.files
    local file = type(files) == "table" and files[1] or nil
    local url = type(file) == "table" and file.url or nil
    if type(url) ~= "string" or url == "" then
      log_mo_error("no file URL returned")
      return false
    end
    if not is_mo_file_url(url) then
      log_mo_error("unsafe file URL returned")
      return false
    end

    wezterm.open_with(url)
    return false
  end

  local img_target = uri:match("^img:(.+)$")
  if img_target then
    local target, _relative_target, err = resolve_target(pane, img_target)
    if err then
      wezterm.log_error("img: " .. err)
      return false
    end

    -- `open(1)` は LaunchServices に dispatch して即 return するため、同期呼び出しでも UI を阻害しない
    local success, _stdout, stderr = wezterm.run_child_process({ "/usr/bin/open", "-a", "Preview", target })
    if not success then
      wezterm.log_error("img: " .. (stderr ~= "" and stderr or "open failed"))
      return false
    end

    return false
  end
end)

return {
  audible_bell = "SystemBeep",
  notification_handling = "AlwaysShow",

  -- disable ligatures: https://wezfurlong.org/wezterm/config/font-shaping.html#advanced-font-shaping-options
  harfbuzz_features = { "calt=0", "clig=0", "liga=0" },

  font = wezterm.font_with_fallback({
    { family = "CaskaydiaCove Nerd Font Mono" },
    { family = "CaskaydiaCove Nerd Font Mono", assume_emoji_presentation = true },
    { family = "Noto Sans CJK JP" },
  }),

  font_size = 13.0,

  color_scheme = "dogrun",

  enable_tab_bar = false,
  enable_scroll_bar = false,

  window_close_confirmation = "NeverPrompt",
  window_decorations = "RESIZE",
  window_padding = {
    left = "1cell",
    right = "1cell",
    top = "0.5cell",
    bottom = "0.5cell",
  },

  initial_cols = 190,
  initial_rows = 60,

  macos_forward_to_ime_modifier_mask = "ALT|CTRL|SHIFT",
  disable_default_key_bindings = true,
  keys = {
    {
      key = "q",
      mods = "SUPER",
      action = wezterm.action.QuitApplication,
    },
    {
      key = "w",
      mods = "SUPER",
      action = wezterm.action.CloseCurrentPane({ confirm = true }),
    },
    {
      key = "n",
      mods = "SUPER",
      action = wezterm.action.SpawnWindow,
    },
    {
      key = "r",
      mods = "SUPER",
      action = wezterm.action.ReloadConfiguration,
    },
    {
      key = "e",
      mods = "SUPER",
      action = wezterm.action_callback(toggle_agentower_sidebar),
    },
    {
      key = "e",
      mods = "SUPER|SHIFT",
      action = wezterm.action_callback(focus_agentower_sidebar),
    },
    {
      key = "]",
      mods = "SUPER",
      action = wezterm.action_callback(step_agentower("\x1b[5;30012~")),
    },
    {
      key = "[",
      mods = "SUPER",
      action = wezterm.action_callback(step_agentower("\x1b[5;30013~")),
    },
    -- ブラウザのタブ切り替えと同じ Shift 付きでも動かす。Shift 付きは IME へ回り修飾キーが外れて "]" だけが届くので、IME の前に照合される物理キーで割り当てる
    {
      key = "phys:RightBracket",
      mods = "SUPER|SHIFT",
      action = wezterm.action_callback(step_agentower("\x1b[5;30012~")),
    },
    {
      key = "phys:LeftBracket",
      mods = "SUPER|SHIFT",
      action = wezterm.action_callback(step_agentower("\x1b[5;30013~")),
    },
    {
      key = "v",
      mods = "SUPER",
      action = wezterm.action.PasteFrom("Clipboard"),
    },
    {
      key = "Enter",
      mods = "SUPER",
      action = wezterm.action.ToggleFullScreen,
    },
    {
      key = "Enter",
      mods = "SHIFT",
      action = wezterm.action.SendString("\n"),
    },
    {
      key = "-",
      mods = "SUPER",
      action = wezterm.action.DecreaseFontSize,
    },
    {
      key = "+",
      mods = "SUPER|SHIFT",
      action = wezterm.action.IncreaseFontSize,
    },
    {
      key = "0",
      mods = "SUPER",
      action = wezterm.action.ResetFontSize,
    },
    {
      key = "u",
      mods = "SUPER",
      action = wezterm.action_callback(function(window)
        local config = window:get_config_overrides() or {}
        if not config.text_background_opacity then
          -- tmux が全セルを明示 bg で塗るので、セルの alpha は text + window * (1 - text) になる。
          -- 0.9 / 0.9 だと 0.99 まで不透明に寄るため、この組でセルを 0.9 に揃える（padding は 0.7）
          config.window_background_opacity = 0.7
          config.text_background_opacity = 2 / 3
        else
          config.window_background_opacity = nil
          config.text_background_opacity = nil
        end
        window:set_config_overrides(config)
      end),
    },
    -- fix wezterm can't send `<C-Q>` key.
    {
      key = "q",
      mods = "CTRL",
      action = wezterm.action.SendString("\x11"),
    },
  },

  disable_default_mouse_bindings = true,
  mouse_bindings = {
    -- Bind 'Up' event of SUPER-Click to open hyperlinks
    {
      event = { Down = { streak = 1, button = "Left" } },
      mods = "SUPER",
      action = wezterm.action.OpenLinkAtMouseCursor,
    },
    -- Disable the 'Down' event of SUPER-Click to avoid weird program behaviors
    {
      event = { Up = { streak = 1, button = "Left" } },
      mods = "SUPER",
      action = wezterm.action.Nop,
    },
  },

  hyperlink_rules = {
    -- URL。\S や \w は和文・全角括弧・句点まで飲み込み（`（https://x/y）。次` が `y）。次` まで伸びる）、
    -- \b も Unicode なので前の和文（`詳細はhttps://`）を取り込む。URL に使える ASCII 文字に絞り、
    -- 和文は直後に / _ - .拡張子 が続くパス中の名前（`/150853_スキルアセス/`）だけ含める。
    -- 末尾の . , ) ' などの句読点は含めない
    {
      regex = [=[(?<![A-Za-z0-9+.\-])[A-Za-z][A-Za-z0-9+.\-]*://[A-Za-z0-9_.\-]+(?:[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]|[^\x00-\x7F\s\p{P}\p{S}]+(?=[/_\-]|\.[A-Za-z0-9]))*[A-Za-z0-9\-_~/#=&+]]=],
      format = "$0",
    },
    -- GitHub の owner/repo#123 は書かれたリポジトリで開く
    {
      regex = [[\b([\w.-]+/[\w.-]+)#(\d+)\b]],
      format = "https://github.com/$1/issues/$2",
    },
    -- 裸の #123 は open-uri でクリックした tmux ウィンドウのリポジトリから開く。
    -- 前が英数字・/・#・& のもの（a#1, owner/repo#1, ##1, &#123;）は対象外。Agentower の ISSUE_REF（issue_links.ts）と同じ
    {
      regex = [[(?<![\w/#&])#(\d+)\b]],
      format = "ghref:$1",
    },
    -- Markdown file paths: abs / rel / ~/ / bare / with :line[:col]
    -- (?!\.\w) で .md.bak 等の誤マッチを除外
    {
      regex = [[[\w./@+~\-]+\.md(?!\.\w)(?::\d+(?::\d+)?)?]],
      format = "mo:$0",
    },
    -- Image file paths: jpg / jpeg / png / gif / webp / heic / svg
    -- (?!\.\w) で foo.png.bak 等の誤マッチを除外
    {
      regex = [[[\w./@+~\-]+\.(jpe?g|png|gif|webp|heic|svg)(?!\.\w)]],
      format = "img:$0",
    },
  },
}
