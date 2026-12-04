-- The T3 Code sidebar: projects, each with its threads, kept current by the shell stream.
local store = require("t3code.store")
local util = require("t3code.util")
local pickers = require("t3code.pickers")

local M = {}

local ns = vim.api.nvim_create_namespace("t3code.sidebar")
local WIDTH = 42
local THREADS_PER_SECTION = 15
local RENDER_MS = 80

local STATUS_HL = {
  running = "DiagnosticInfo",
  starting = "DiagnosticInfo",
  preparing = "DiagnosticInfo",
  queued = "Comment",
  waiting = "DiagnosticWarn",
  failed = "DiagnosticError",
  completed = "DiagnosticOk",
  interrupted = "Comment",
  cancelled = "Comment",
  idle = "Comment",
}

--- The desktop sidebar's order: Pinned, the main list, then Working, Snoozed, and Settled shelves.
local SECTIONS = {
  { id = "pinned", title = "Pinned", hl = "Special" },
  { id = "active", title = "Threads", hl = "Directory", always = true },
  { id = "working", title = "Working", hl = "DiagnosticInfo" },
  { id = "snoozed", title = "Snoozed", hl = "Comment", collapsed = true },
  { id = "settled", title = "Settled", hl = "Comment", collapsed = true, always = true },
}

local function parse_time(value)
  if type(value) ~= "string" then
    return nil
  end
  local y, mo, d, h, mi, sec = value:match("^(%d+)-(%d+)-(%d+)T(%d+):(%d+):(%d+)")
  if not y then
    return nil
  end
  -- Days since the epoch from the civil date, so no timezone or DST is involved.
  y, mo = tonumber(y), tonumber(mo)
  if mo <= 2 then
    y = y - 1
  end
  local era = math.floor(y / 400)
  local yoe = y - era * 400
  local doy = math.floor((153 * (mo + (mo > 2 and -3 or 9)) + 2) / 5) + tonumber(d) - 1
  local doe = yoe * 365 + math.floor(yoe / 4) - math.floor(yoe / 100) + doy
  local days = era * 146097 + doe - 719468
  return days * 86400 + tonumber(h) * 3600 + tonumber(mi) * 60 + tonumber(sec)
end

--- Whether the server counts the thread as working: a run is under way and nothing is waiting on you.
---@param thread table
local function is_working(thread)
  if thread.pendingRuntimeRequest ~= nil then
    return false
  end
  return thread.activeRunId ~= nil
    or thread.activityRunStatus ~= nil
    or thread.status == "running"
    or thread.status == "starting"
    or thread.status == "preparing"
end

--- Which section a thread belongs to: snoozed, then settled, then pinned, then working, else main.
---@param thread table
---@param now integer
local function section_of(thread, now)
  local wake = parse_time(thread.snoozedUntil)
  -- A snoozed thread that needs you (an approval or question) wakes early.
  if wake and wake > now and thread.pendingRuntimeRequest == nil then
    return "snoozed"
  end
  if thread.settledOverride == "settled" then
    return "settled"
  end
  if thread.pinnedAt ~= nil then
    return "pinned"
  end
  return is_working(thread) and "working" or "active"
end

M.section_of = section_of

--- Sorts live threads into the sidebar's sections.
---@param threads table[] newest first
---@param now integer
---@return table<string, table[]>
function M.sections(threads, now)
  local out = { pinned = {}, active = {}, working = {}, snoozed = {}, settled = {} }
  for _, thread in ipairs(threads) do
    local list = out[section_of(thread, now)]
    list[#list + 1] = thread
  end
  table.sort(out.pinned, function(a, b)
    local ka, kb = a.pinOrderKey, b.pinOrderKey
    if ka and kb and ka ~= kb then
      return ka < kb
    end
    return (a.pinnedAt or "") > (b.pinnedAt or "")
  end)
  table.sort(out.snoozed, function(a, b)
    return (a.snoozedUntil or "") < (b.snoozedUntil or "")
  end)
  table.sort(out.settled, function(a, b)
    return (a.settledAt or a.updatedAt or "") > (b.settledAt or b.updatedAt or "")
  end)
  return out
end

---@class t3code.SidebarState
---@field buf integer|nil
---@field nodes table[]  line index -> { kind, id }
---@field collapsed table<string, boolean>
---@field expanded_all table<string, boolean>
---@field timer uv.uv_timer_t|nil
local state = { nodes = {}, collapsed = {}, expanded_all = {} }
local subscribed = false

local function valid()
  return state.buf and vim.api.nvim_buf_is_valid(state.buf)
end

local function render()
  if not valid() then
    return
  end
  local lines, marks, nodes = {}, {}, {}
  local function add(text, node, hls)
    lines[#lines + 1] = text
    nodes[#lines] = node
    for _, hl in ipairs(hls or {}) do
      marks[#marks + 1] = { #lines - 1, hl[1], hl[2], hl[3] }
    end
  end

  local client = require("t3code").status()
  add(("T3 Code  %s"):format(client == "connected" and "" or ("(" .. client .. ")")), { kind = "header" }, { { 0, -1, "Title" } })
  add("", { kind = "none" })

  local sections = M.sections(store.list(), os.time())
  local multiple_projects = vim.tbl_count(store.projects) > 1
  local any = false
  for _, section in ipairs(SECTIONS) do
    local threads = sections[section.id]
    -- Pinned and Working appear only when they have something; the rest always show.
    if #threads > 0 or section.always then
      any = any or #threads > 0
      local collapsed = state.collapsed[section.id]
      if collapsed == nil then
        collapsed = section.collapsed or false
      end
      add(
        ("%s %s  %d"):format(collapsed and "▸" or "▾", section.title, #threads),
        { kind = "section", id = section.id },
        { { 0, -1, section.hl } }
      )
      if not collapsed then
        local shown = state.expanded_all[section.id] and #threads or math.min(#threads, THREADS_PER_SECTION)
        for i = 1, shown do
          local thread = threads[i]
          local icon = pickers.STATUS_ICON[thread.status] or "·"
          local title = thread.title:gsub("%s+", " ")
          local room = WIDTH - 5
          if vim.fn.strdisplaywidth(title) > room then
            title = vim.fn.strcharpart(title, 0, room - 1) .. "…"
          end
          local node = { kind = "thread", id = thread.id }
          add(("  %s %s"):format(icon, title), node, { { 0, 4, STATUS_HL[thread.status] or "Comment" } })
          -- The second line: what it needs from you, its project, and how long ago it moved.
          local parts = {}
          local hls = {}
          if thread.pendingRuntimeRequest ~= nil then
            parts[#parts + 1] = "needs you"
            hls[#hls + 1] = { 4, 4 + #parts[1], "DiagnosticWarn" }
          end
          if multiple_projects then
            parts[#parts + 1] = (store.projects[thread.projectId] or {}).title or "No project"
          end
          parts[#parts + 1] = util.ago(thread.updatedAt)
          local meta = "    " .. table.concat(parts, " · ")
          if vim.fn.strdisplaywidth(meta) > WIDTH - 1 then
            meta = vim.fn.strcharpart(meta, 0, WIDTH - 2) .. "…"
          end
          add(meta, vim.tbl_extend("force", node, { meta = true }), vim.list_extend({ { 0, -1, "Comment" } }, hls))
        end
        if #threads > shown then
          add(("    … %d more"):format(#threads - shown), { kind = "more", id = section.id }, { { 0, -1, "Comment" } })
        end
      end
    end
  end

  if not any then
    add(store.synced and "No threads yet." or "Connecting…", { kind = "none" }, { { 0, -1, "Comment" } })
  end

  vim.bo[state.buf].modifiable = true
  vim.api.nvim_buf_set_lines(state.buf, 0, -1, false, lines)
  vim.bo[state.buf].modifiable = false
  vim.api.nvim_buf_clear_namespace(state.buf, ns, 0, -1)
  for _, mark in ipairs(marks) do
    local row, from, to, group = mark[1], mark[2], mark[3], mark[4]
    vim.api.nvim_buf_set_extmark(state.buf, ns, row, from, {
      end_col = to == -1 and #lines[row + 1] or to,
      hl_group = group,
    })
  end
  state.nodes = nodes
end

local function schedule_render()
  if state.timer or not valid() then
    return
  end
  local timer = assert(vim.uv.new_timer())
  state.timer = timer
  timer:start(
    RENDER_MS,
    0,
    vim.schedule_wrap(function()
      timer:close()
      state.timer = nil
      render()
    end)
  )
end

--- Keymaps run in the sidebar window, so the cursor is the current window's.
local function node_at_cursor()
  return state.nodes[vim.api.nvim_win_get_cursor(0)[1]]
end

local function set_keymaps(buf)
  local function map(lhs, fn, desc)
    vim.keymap.set("n", lhs, fn, { buffer = buf, nowait = true, desc = "T3: " .. desc })
  end
  local function section_collapsed(id)
    local collapsed = state.collapsed[id]
    if collapsed == nil then
      local section = vim.iter(SECTIONS):find(function(x) return x.id == id end)
      collapsed = section and section.collapsed or false
    end
    return collapsed
  end
  local function set_collapsed(id, collapsed)
    state.collapsed[id] = collapsed
    render()
  end
  local function activate()
    local node = node_at_cursor()
    if not node then
      return
    end
    if node.kind == "thread" then
      require("t3code").open(node.id)
    elseif node.kind == "section" then
      set_collapsed(node.id, not section_collapsed(node.id))
    elseif node.kind == "more" then
      state.expanded_all[node.id] = true
      render()
    end
  end
  -- As in a file tree: `l` opens a closed section (then steps into it) or a thread, `h` closes the
  -- section or, from a row inside one, goes up to its header.
  local function expand()
    local node = node_at_cursor()
    if node and node.kind == "section" and section_collapsed(node.id) then
      set_collapsed(node.id, false)
    elseif node and node.kind == "section" then
      vim.cmd("normal! j")
    else
      activate()
    end
  end
  local function collapse()
    local node = node_at_cursor()
    if not node then
      return
    end
    if node.kind == "section" then
      if not section_collapsed(node.id) then
        set_collapsed(node.id, true)
      end
      return
    end
    local row = vim.api.nvim_win_get_cursor(0)[1]
    for line = row - 1, 1, -1 do
      if state.nodes[line] and state.nodes[line].kind == "section" then
        return vim.api.nvim_win_set_cursor(0, { line, 0 })
      end
    end
  end
  -- A thread takes two lines; j and k move between threads, not lines.
  local function step(direction)
    return function()
      for _ = 1, vim.v.count1 do
        local row = vim.api.nvim_win_get_cursor(0)[1]
        local target = row + direction
        while state.nodes[target] and state.nodes[target].meta do
          target = target + direction
        end
        if not state.nodes[target] then
          break
        end
        vim.api.nvim_win_set_cursor(0, { target, 0 })
      end
    end
  end
  map("j", step(1), "next row")
  map("k", step(-1), "previous row")
  map("l", expand, "open section / thread")
  map("h", collapse, "close section / go to its header")
  map("<CR>", activate, "open thread / fold section")
  map("o", activate, "open thread / fold section")
  local function project_at_cursor()
    local node = node_at_cursor()
    if not node then
      return nil
    end
    if node.kind == "thread" then
      return store.projects[store.threads[node.id].projectId]
    end
  end
  map("n", function()
    require("t3code").new_thread(project_at_cursor())
  end, "new thread in this project")
  map("w", function()
    require("t3code").new_thread(project_at_cursor(), { ask = true })
  end, "new thread, choosing where it runs")
  map("N", function()
    require("t3code").new_thread()
  end, "new thread (project from cwd)")
  map("/", function()
    require("t3code").search()
  end, "search threads")
  map("R", render, "redraw")
  require("t3code.organize").map(buf, function()
    local node = node_at_cursor()
    return node and node.kind == "thread" and node.id or nil
  end)
  map("q", function()
    require("t3code.ui.layout").close()
  end, "close the T3 Code tab")
end

M.WIDTH = WIDTH

--- The sidebar buffer, created on first use.
function M.buffer()
  if not valid() then
    state.buf = vim.api.nvim_create_buf(false, true)
    vim.bo[state.buf].buftype = "nofile"
    vim.bo[state.buf].bufhidden = "hide"
    vim.bo[state.buf].swapfile = false
    vim.bo[state.buf].filetype = "t3code-sidebar"
    vim.api.nvim_buf_set_name(state.buf, "t3code://sidebar")
    set_keymaps(state.buf)
  end
  return state.buf
end

--- Shows the sidebar in `w`, which the layout has just split off.
---@param w integer
function M.attach(w)
  vim.api.nvim_win_set_buf(w, M.buffer())
  for opt, value in pairs({
    winfixwidth = true,
    winfixbuf = true,
    winbar = "",
    number = false,
    relativenumber = false,
    signcolumn = "no",
    foldcolumn = "0",
    wrap = false,
    cursorline = true,
    list = false,
    spell = false,
  }) do
    vim.wo[w][opt] = value
  end
  if not subscribed then
    subscribed = true
    store.on_change(schedule_render)
  end
  render()
end

--- Opens the T3 Code tab with the sidebar focused.
function M.open()
  local client, err = require("t3code").client()
  if not client then
    return vim.notify("t3code: " .. err, vim.log.levels.ERROR)
  end
  require("t3code.ui.layout").open()
end

function M.close()
  require("t3code.ui.layout").close()
end

function M.toggle()
  require("t3code.ui.layout").toggle()
end

return M
