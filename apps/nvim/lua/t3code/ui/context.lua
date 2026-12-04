-- The right-hand panel of the desktop thread view: where the thread runs, how to open it, its
-- branch, the pull request, and what it changed. Each row is a key press away.
local store = require("t3code.store")

local M = {}

M.WIDTH = 38
local MAX_FILES = 12
local REFRESH_MS = 400

local ns = vim.api.nvim_create_namespace("t3code-context")
local buf ---@type integer|nil
local thread_id ---@type string|nil
local status ---@type table|nil  the last vcs.refreshStatus result for the thread's checkout
local status_err ---@type string|nil
local rows = {} ---@type table<integer, fun()>
local refresh_timer ---@type uv.uv_timer_t|nil
local last_thread_status ---@type string|nil

---@return integer
function M.buffer()
  if buf and vim.api.nvim_buf_is_valid(buf) then
    return buf
  end
  buf = vim.api.nvim_create_buf(false, true)
  vim.bo[buf].buftype = "nofile"
  vim.bo[buf].bufhidden = "hide"
  vim.bo[buf].swapfile = false
  vim.bo[buf].filetype = "t3code-context"
  vim.api.nvim_buf_set_name(buf, "t3code://context")
  M.set_keymaps()
  return buf
end

---@param win integer
function M.attach(win)
  vim.wo[win].winfixbuf = false
  vim.api.nvim_win_set_buf(win, M.buffer())
  for opt, value in pairs({
    winfixbuf = true,
    winfixwidth = true,
    number = false,
    relativenumber = false,
    signcolumn = "no",
    foldcolumn = "0",
    cursorline = true,
    wrap = false,
    list = false,
    spell = false,
    winbar = "%#Title# Thread",
  }) do
    vim.wo[win][opt] = value
  end
end

---@return string|nil cwd the checkout the thread works in
local function checkout()
  local thread = thread_id and store.threads[thread_id]
  if not thread then
    return nil
  end
  local project = store.projects[thread.projectId]
  return thread.worktreePath or (project and project.workspaceRoot)
end

local function width(text)
  return vim.fn.strdisplaywidth(text)
end

--- "left        right" within the panel.
local function spread(left, right)
  return left .. (" "):rep(math.max(1, M.WIDTH - 2 - width(left) - width(right))) .. right
end

local function run_script(script)
  local cwd = checkout()
  if not cwd then
    return
  end
  vim.cmd("tabnew")
  vim.cmd("tcd " .. vim.fn.fnameescape(cwd))
  vim.fn.jobstart({ vim.o.shell, "-c", script.command }, { term = true, cwd = cwd })
  vim.cmd("file " .. vim.fn.fnameescape("t3code://" .. script.name))
end

local function edit_checkout()
  local cwd = checkout()
  if not cwd then
    return
  end
  vim.cmd("tabnew")
  vim.cmd("tcd " .. vim.fn.fnameescape(cwd))
  local ok, snacks = pcall(require, "snacks")
  if ok and snacks.picker then
    return snacks.picker.files({ cwd = cwd })
  end
  vim.cmd("edit .")
end

local function pick_script()
  local thread = thread_id and store.threads[thread_id]
  local project = thread and store.projects[thread.projectId]
  local items = {}
  for _, script in ipairs(project and project.scripts or {}) do
    items[#items + 1] = { label = ("%s  ·  %s"):format(script.name, script.command), value = script }
  end
  if #items == 0 then
    return vim.notify("t3code: this project has no actions", vim.log.levels.INFO)
  end
  require("t3code.pickers").pick({ title = "Actions", items = items, on_select = run_script })
end

--- Commit, push, and open a pull request, as the desktop button does. Outward-facing, so it asks.
local function push_and_create_pr()
  local cwd = checkout()
  local thread = thread_id and store.threads[thread_id]
  if not cwd or not thread then
    return
  end
  local branch = status and status.refName or "this checkout"
  if vim.fn.confirm(("Commit, push %s, and create a pull request?"):format(branch), "&Yes\n&No", 2) ~= 1 then
    return
  end
  local util = require("t3code.util")
  vim.notify("t3code: pushing…", vim.log.levels.INFO)
  local t3 = require("t3code")
  local client = t3.client()
  if not client then
    return
  end
  return client:stream("git.runStackedAction", function()
    return {
      actionId = util.uuid(),
      cwd = cwd,
      action = "commit_push_pr",
      threadId = thread.id,
      projectId = thread.projectId,
    }
  end, {
    on_item = function(event)
      if event.kind == "phase_started" then
        vim.notify("t3code: " .. event.label, vim.log.levels.INFO)
      elseif event.kind == "action_failed" then
        vim.notify("t3code: " .. event.message, vim.log.levels.ERROR)
      elseif event.kind == "action_finished" then
        local url = event.result and event.result.pr and event.result.pr.url
        vim.notify("t3code: done" .. (url and (" — " .. url) or ""), vim.log.levels.INFO)
        vim.schedule(M.refresh)
      end
    end,
    on_end = function(err)
      if err then
        vim.notify("t3code: " .. err.message, vim.log.levels.ERROR)
      end
    end,
    once = true,
  })
end

local function open_pr(pr)
  if pcall(require, "octo") then
    return require("t3code.github").open_pr(thread_id)
  end
  vim.ui.open(pr.url)
end

local function render()
  if not buf or not vim.api.nvim_buf_is_valid(buf) then
    return
  end
  local lines, marks = {}, {}
  rows = {}
  local function add(text, hl, action)
    lines[#lines + 1] = text
    if hl then
      marks[#marks + 1] = { #lines - 1, 0, -1, hl }
    end
    if action then
      rows[#lines] = action
    end
  end
  local rule = (" "):rep(1) .. ("─"):rep(M.WIDTH - 3)

  local thread = thread_id and store.threads[thread_id]
  if not thread then
    add("")
    add("  Open a thread to see where it", "Comment")
    add("  runs and what it changed.", "Comment")
  else
    local project = store.projects[thread.projectId]
    add("")
    add(spread("  󰌢  " .. vim.uv.os_gethostname():gsub("%.local.*$", ""), ""), "Title")
    add("")
    add(spread("  󰏬  Edit checkout", "e "), nil, edit_checkout)
    if project and #(project.scripts or {}) > 0 then
      add(spread("  󰒓  Actions", ("%d  "):format(#project.scripts)), nil, pick_script)
    end
    add(rule, "Comment")

    local branch = status and status.refName
    if status and status.vcs and status.vcs.kind == "jj" then
      branch = (status.vcs.bookmarks[1]) or ("@ " .. (status.vcs.changeId or "?"))
    end
    branch = branch or thread.branch or (status_err and "unavailable") or "…"
    add("  󰘬  " .. branch, "Special")
    if status and status.aheadCount and status.aheadCount > 0 then
      add(("     ↑%d ahead"):format(status.aheadCount), "Comment")
    end
    local pr = status and status.pr
    if pr then
      add(spread(("  󰊤  PR #%d"):format(pr.number), pr.state or ""), "Function", function()
        open_pr(pr)
      end)
    else
      add("  󰊤  Push & create PR", nil, push_and_create_pr)
    end

    local tree = status and status.workingTree
    local files = tree and tree.files or {}
    local total = tree and ("+%d −%d"):format(tree.insertions, tree.deletions) or ""
    local changes_row = #lines + 1
    add(spread("  󰈙  Changes", total), nil, function()
      require("t3code").diff(thread_id)
    end)
    if tree then
      marks[#marks + 1] = { changes_row - 1, #"  󰈙  Changes" + 1, -1, "Comment" }
    end
    for i, file in ipairs(files) do
      if i > MAX_FILES then
        add(("     … %d more"):format(#files - MAX_FILES), "Comment", function()
          require("t3code").diff(thread_id)
        end)
        break
      end
      local name = file.path
      local stats = ("+%d −%d"):format(file.insertions, file.deletions)
      local room = M.WIDTH - 8 - width(stats)
      if width(name) > room then
        name = "…" .. name:sub(-(room - 1))
      end
      add(spread("     " .. name, stats .. " "), nil, function()
        local cwd = checkout()
        if cwd then
          require("t3code.util").open_file(cwd .. "/" .. file.path)
        end
      end)
    end
    if status_err then
      add("")
      add("  " .. status_err, "WarningMsg")
    end
  end

  vim.bo[buf].modifiable = true
  vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
  vim.bo[buf].modifiable = false
  vim.api.nvim_buf_clear_namespace(buf, ns, 0, -1)
  for _, mark in ipairs(marks) do
    local row, col = mark[1], mark[2]
    vim.api.nvim_buf_set_extmark(buf, ns, row, math.min(col, #lines[row + 1]), { end_row = row, end_col = #lines[row + 1], hl_group = mark[4] })
  end
  -- Added and removed counts keep the diff colors the desktop panel uses.
  for lnum, line in ipairs(lines) do
    for _, pat in ipairs({ { "%+%d+", "Added" }, { "−%d+", "Removed" } }) do
      local from = 1
      while true do
        local s, e = line:find(pat[1], from)
        if not s then
          break
        end
        vim.api.nvim_buf_set_extmark(buf, ns, lnum - 1, s - 1, { end_col = e, hl_group = pat[2] })
        from = e + 1
      end
    end
  end
end

--- Reads the checkout's status; many changes in a row (a streaming turn) collapse into one read.
function M.refresh()
  if refresh_timer then
    return
  end
  local cwd = checkout()
  if not cwd then
    return render()
  end
  local timer = assert(vim.uv.new_timer())
  refresh_timer = timer
  timer:start(
    REFRESH_MS,
    0,
    vim.schedule_wrap(function()
      timer:close()
      refresh_timer = nil
      local asked = thread_id
      require("t3code").request("vcs.refreshStatus", { cwd = cwd }, function(err, result)
        if asked ~= thread_id then
          return
        end
        status, status_err = (not err) and result or status, err and err.message or nil
        render()
      end)
    end)
  )
end

--- Points the panel at a thread.
---@param id string|nil
function M.set_thread(id)
  if id ~= thread_id then
    thread_id, status, status_err, last_thread_status = id, nil, nil, nil
  end
  render()
  M.refresh()
end

--- Re-read the checkout when the thread finishes a run: that is when its files have changed.
function M.on_store_change()
  local thread = thread_id and store.threads[thread_id]
  if not thread then
    return
  end
  if thread.status ~= last_thread_status then
    last_thread_status = thread.status
    M.refresh()
  end
end

function M.set_keymaps()
  local function map(lhs, fn, desc)
    vim.keymap.set("n", lhs, fn, { buffer = buf, nowait = true, desc = "T3: " .. desc })
  end
  map("<CR>", function()
    local action = rows[vim.api.nvim_win_get_cursor(0)[1]]
    if action then
      action()
    end
  end, "do the row's action")
  map("e", edit_checkout, "edit the checkout")
  map("r", M.refresh, "refresh")
  map("q", function()
    if not require("t3code.ui.layout").focus_sidebar() then
      vim.cmd("close")
    end
  end, "back to the sidebar")
end

return M
