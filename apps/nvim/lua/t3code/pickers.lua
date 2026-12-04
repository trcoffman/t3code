-- One small interface over the pickers people use. `pick` shows a fixed list; `live` asks the
-- server on every keystroke, since thread search runs there (SQLite over every message).
local store = require("t3code.store")
local util = require("t3code.util")

local M = {}

local MIN_QUERY = 2 -- the server rejects shorter searches

---@class t3code.PickItem
---@field label string  what the picker shows and matches
---@field value any     passed to on_select
---@field preview string|nil  markdown for the preview pane

---@class t3code.PickOpts
---@field title string
---@field on_select fun(value: any)

local STATUS_ICON = {
  idle = "○",
  queued = "◌",
  preparing = "◌",
  starting = "◌",
  running = "●",
  waiting = "?",
  completed = "✓",
  failed = "✗",
  interrupted = "■",
  cancelled = "■",
}
M.STATUS_ICON = STATUS_ICON

local function backend()
  local want = require("t3code").config.picker
  if want ~= "auto" then
    return want
  end
  local ok, snacks = pcall(require, "snacks")
  if ok and snacks.picker then
    return "snacks"
  end
  if pcall(require, "fzf-lua") then
    return "fzf-lua"
  end
  return "select"
end

--- fzf lines carry the index so a selection maps back to its item.
local function fzf_line(index, label)
  local clean = label:gsub("[\t\n]", " ")
  return ("%d\t%s"):format(index, clean)
end

local function snacks_item(index, item)
  return {
    idx = index,
    text = item.label,
    value = item.value,
    preview = item.preview and { text = item.preview, ft = "markdown" } or nil,
  }
end

--- Lists without previews (project, workspace) get snacks' compact select layout; with previews, its default.
local function snacks_layout(items)
  for _, item in ipairs(items) do
    if item.preview then
      return { preview = "preview" }
    end
  end
  return { layout = { preset = "select" } }
end

local function snacks_confirm(on_select)
  return function(picker, item)
    picker:close()
    if item then
      vim.schedule(function()
        on_select(item.value)
      end)
    end
  end
end

local function snacks_format(item)
  return { { item.text } }
end

local function fzf_actions(lookup, on_select)
  return {
    ["default"] = function(selected)
      local index = tonumber((selected[1] or ""):match("^(%d+)"))
      local item = index and lookup()[index]
      if item then
        on_select(item.value)
      end
    end,
  }
end

---@param opts t3code.PickOpts & { items: t3code.PickItem[] }
function M.pick(opts)
  local which = backend()
  -- Pickers hand focus back wherever they like; a choice about this window's thread acts from it.
  local origin = vim.api.nvim_get_current_win()
  local select = opts.on_select
  opts = vim.tbl_extend("force", opts, {
    on_select = function(value)
      if vim.api.nvim_win_is_valid(origin) then
        vim.api.nvim_set_current_win(origin)
      end
      select(value)
    end,
  })
  if which == "snacks" then
    local items = {}
    for i, item in ipairs(opts.items) do
      items[i] = snacks_item(i, item)
    end
    return require("snacks").picker.pick(vim.tbl_extend("force", {
      title = opts.title,
      items = items,
      format = snacks_format,
      confirm = snacks_confirm(opts.on_select),
    }, snacks_layout(opts.items)))
  elseif which == "fzf-lua" then
    local lines = {}
    for i, item in ipairs(opts.items) do
      lines[i] = fzf_line(i, item.label)
    end
    return require("fzf-lua").fzf_exec(lines, {
      prompt = opts.title .. "> ",
      fzf_opts = { ["--delimiter"] = "\t", ["--with-nth"] = "2.." },
      actions = fzf_actions(function()
        return opts.items
      end, opts.on_select),
    })
  end
  vim.ui.select(opts.items, {
    prompt = opts.title,
    format_item = function(item)
      return item.label
    end,
  }, function(item)
    if item then
      opts.on_select(item.value)
    end
  end)
end

---@param opts t3code.PickOpts & { fetch: fun(query: string, cb: fun(items: t3code.PickItem[])), query: string|nil }
function M.live(opts)
  local which = backend()
  if which == "snacks" then
    return require("snacks").picker.pick({
      title = opts.title,
      live = true,
      search = opts.query,
      format = snacks_format,
      preview = "preview",
      finder = function(_, ctx)
        local query = vim.trim(ctx.filter.search or "")
        return function(emit)
          if #query < MIN_QUERY then
            return
          end
          local found
          opts.fetch(query, function(items)
            found = items
            ctx.async:resume()
          end)
          ctx.async:suspend()
          for i, item in ipairs(found or {}) do
            emit(snacks_item(i, item))
          end
        end
      end,
      confirm = snacks_confirm(opts.on_select),
    })
  elseif which == "fzf-lua" then
    local shown = {}
    return require("fzf-lua").fzf_live(function(args)
      local query = vim.trim(type(args) == "table" and args[1] or args or "")
      return function(fzf_cb)
        if #query < MIN_QUERY then
          return fzf_cb()
        end
        opts.fetch(query, function(items)
          shown = items
          for i, item in ipairs(items) do
            fzf_cb(fzf_line(i, item.label))
          end
          fzf_cb()
        end)
      end
    end, {
      prompt = opts.title .. "> ",
      query = opts.query,
      fzf_opts = { ["--delimiter"] = "\t", ["--with-nth"] = "2.." },
      actions = fzf_actions(function()
        return shown
      end, opts.on_select),
    })
  end
  vim.ui.input({ prompt = opts.title .. ": ", default = opts.query }, function(query)
    query = vim.trim(query or "")
    if #query < MIN_QUERY then
      return
    end
    opts.fetch(query, function(items)
      if #items == 0 then
        return vim.notify("t3code: no matches", vim.log.levels.INFO)
      end
      M.pick({ title = opts.title, items = items, on_select = opts.on_select })
    end)
  end)
end

---@param thread table a thread shell
local function thread_label(thread)
  local project = store.projects[thread.projectId]
  return ("%s %-12s %s%s  %s"):format(
    STATUS_ICON[thread.status] or "·",
    project and project.title:sub(1, 12) or "?",
    thread.title,
    thread.branch and ("  [" .. thread.branch .. "]") or "",
    util.ago(thread.updatedAt)
  )
end

local function thread_preview(thread)
  local lines = { "# " .. thread.title, "" }
  local project = store.projects[thread.projectId]
  lines[#lines + 1] = ("- **Status:** %s"):format(thread.status)
  if project then
    lines[#lines + 1] = ("- **Project:** %s (`%s`)"):format(project.title, project.workspaceRoot)
  end
  if thread.branch then
    lines[#lines + 1] = ("- **Branch:** `%s`"):format(thread.branch)
  end
  local last = thread.latestVisibleMessage
  if last then
    vim.list_extend(lines, { "", ("**%s:**"):format(last.role), "" })
    vim.list_extend(lines, util.lines(last.text))
  end
  return table.concat(lines, "\n")
end

local function open(thread_id)
  require("t3code.ui.thread").open(thread_id)
end

--- Runs `fn` once the first shell snapshot has arrived, rather than showing an empty list.
function M.when_ready(fn)
  local client, err = require("t3code").client()
  if not client then
    return vim.notify("t3code: " .. err, vim.log.levels.ERROR)
  end
  if store.synced then
    return fn()
  end
  local waited = 0
  local timer = assert(vim.uv.new_timer())
  timer:start(
    0,
    100,
    vim.schedule_wrap(function()
      waited = waited + 100
      if store.synced or waited > 8000 then
        timer:stop()
        timer:close()
        if store.synced then
          fn()
        else
          vim.notify("t3code: no data from the server yet (" .. client.status .. ")", vim.log.levels.WARN)
        end
      end
    end)
  )
end

---@param opts { archived: boolean? }?
function M.threads(opts)
  opts = opts or {}
  M.when_ready(function()
    local items = {}
    for _, thread in ipairs(store.list({ archived = opts.archived })) do
      items[#items + 1] = { label = thread_label(thread), value = thread.id, preview = thread_preview(thread) }
    end
    M.pick({ title = opts.archived and "T3 archived threads" or "T3 threads", items = items, on_select = open })
  end)
end

---@param query string|nil
function M.search(query)
  M.when_ready(function()
    M.live({
      title = "T3 search",
      query = query,
      on_select = open,
      fetch = function(text, cb)
        require("t3code").request("orchestration.searchThreads", { query = text, limit = 30 }, function(err, result)
          if err then
            vim.notify("t3code: search failed: " .. err.message, vim.log.levels.ERROR)
            return cb({})
          end
          local items = {}
          for _, match in ipairs(result.matches or {}) do
            local thread = store.threads[match.threadId]
            local title = thread and thread.title or match.threadId
            local snippet = (match.snippet or ""):gsub("%s+", " ")
            items[#items + 1] = {
              label = ("%s  %s: %s"):format(title, match.source == "user" and "you" or "agent", snippet),
              value = match.threadId,
              preview = ("# %s\n\n_%s message_\n\n%s"):format(title, match.source, match.snippet or ""),
            }
          end
          cb(items)
        end)
      end,
    })
  end)
end

--- Projects, for choosing where a new thread goes.
---@param on_select fun(project: table)
function M.projects(on_select)
  M.when_ready(function()
    local items = {}
    for _, project in pairs(store.projects) do
      if not project.archivedAt then
        items[#items + 1] = { label = ("%s  %s"):format(project.title, project.workspaceRoot), value = project }
      end
    end
    table.sort(items, function(a, b)
      return a.label < b.label
    end)
    M.pick({ title = "T3 project", items = items, on_select = on_select })
  end)
end

return M
