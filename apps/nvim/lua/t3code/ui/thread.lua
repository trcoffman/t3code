-- A thread as a markdown buffer (so render-markdown.nvim and friends apply) fed by the thread
-- stream. The buffer is read-only; messages go through the composer split.
local store = require("t3code.store")
local util = require("t3code.util")

local M = {}

local ns = vim.api.nvim_create_namespace("t3code")
local RENDER_MS = 50 -- streaming deltas arrive faster than anyone reads
local REFETCH_MS = 300
local OUTPUT_TAIL = 15

---@class t3code.ThreadView
---@field thread_id string
---@field buf integer
---@field items table[]            turn items in display order
---@field index table<string, integer>
---@field stream { cancel: fun() }|nil
---@field render_timer uv.uv_timer_t|nil
---@field refetch_timer uv.uv_timer_t|nil
---@field projection table|nil
---@field folds { [1]: integer, [2]: integer }[]  line ranges of the command blocks
---@field chosen table<string, any>  settings picked here that the shell has not caught up with

---@type table<string, t3code.ThreadView>
local views = {}
local last_shown ---@type string|nil the thread most recently put in the content window

local function quote(text, max)
  local lines = util.lines(text)
  local out = {}
  for i = 1, math.min(#lines, max or #lines) do
    out[#out + 1] = "> " .. lines[i]
  end
  if max and #lines > max then
    out[#out + 1] = ("> … (%d more lines)"):format(#lines - max)
  end
  return out
end

local function tail(text, count)
  local lines = util.lines((text or ""):gsub("\n+$", ""))
  if #lines <= count then
    return lines
  end
  local out = { ("… (%d earlier lines)"):format(#lines - count) }
  vim.list_extend(out, vim.list_slice(lines, #lines - count + 1))
  return out
end

local root ---@type string|nil the open thread's checkout, so paths read relative to it

local function relative(text)
  if not root or not text then
    return text
  end
  return (text:gsub(vim.pesc(root) .. "/", ""))
end

--- Each renderer returns the item's lines. Types without one still show up, as a single line.
local renderers = {
  user_message = function(item)
    local lines = { "## You", "" }
    -- The composer's `[Image #1]` markers would read as links; show them as the code they are.
    vim.list_extend(lines, util.lines((item.text or ""):gsub("%[Image #(%d+)%]", "`[Image #%1]`")))
    local images = require("t3code.attachments")
    local draw = images.can_display()
    for i, attachment in ipairs(item.attachments or {}) do
      lines[#lines + 1] = i == 1 and "" or nil
      -- snacks.image draws a markdown image in place; without it, name the file.
      local path = draw and attachment.type == "image" and images.stored_path(attachment)
      lines[#lines + 1] = path and ("![%s](%s)"):format(attachment.name, path) or ("󰋩 `%s`"):format(attachment.name or attachment.type)
    end
    return lines
  end,
  assistant_message = function(item)
    local lines = { "## Assistant" .. (item.streaming and " ▍" or ""), "" }
    vim.list_extend(lines, util.lines(item.text))
    return lines
  end,
  reasoning = function(item)
    if item.streaming then
      -- A fixed height while it streams; the reasoning's own length would move everything below.
      local last = util.lines(item.text or "")
      local text = vim.trim(last[#last] or "")
      return { "> *thinking* ▍ " .. (#text > 90 and text:sub(1, 90) .. "…" or text) }
    end
    local lines = { "> *thinking*" }
    vim.list_extend(lines, quote(item.text, 3))
    return lines
  end,
  dynamic_tool = function(item)
    return { "· " .. relative(item.title or item.toolName or "tool") }
  end,
  command_execution = function(item)
    if item.title == "Workspace ready" then
      return { "· Workspace ready" }
    end
    -- A quote, not a fence: a closed fold over a fenced block shows the renderer's code bar, not the command.
    local lines = { "> $ " .. (item.input or "") .. (item.status == "running" and "  ▍" or "") }
    for _, line in ipairs(tail(item.output, OUTPUT_TAIL)) do
      lines[#lines + 1] = "> " .. line
    end
    if item.exitCode and item.exitCode ~= 0 then
      lines[#lines + 1] = ("> *exit %d*"):format(item.exitCode)
    end
    return lines
  end,
  file_change = function(item)
    local stats = (item.additions or item.deletions) and ("  (+%d −%d)"):format(item.additions or 0, item.deletions or 0) or ""
    return { ("✎ `%s`%s"):format(relative(item.fileName), stats) }
  end,
  approval_request = function(item)
    local what = relative(item.prompt or item.reason or item.requestKind or "")
    if item.status == "waiting" then
      return {
        ("### ⚠ Approval needed: `%s`"):format(what),
        "",
        "*`a` accept · `A` accept for session · `d` decline*",
      }
    end
    return { ("✓ Answered: `%s`"):format(what) }
  end,
  user_input_request = function(item)
    local waiting = item.status == "waiting" or (item.questionAnswer == nil and item.status ~= "completed" and item.status ~= "cancelled")
    local lines = { waiting and "### ❓ The agent is asking" or "### ❓ Question" }
    local given = item.questionAnswer and item.questionAnswer.answers or {}
    for _, question in ipairs(item.questions or {}) do
      vim.list_extend(lines, { "", ("**%s** · %s"):format(question.header, question.question) })
      local answer = given[question.id]
      if type(answer) == "table" and answer.answers then
        answer = answer.answers
      end
      if waiting then
        for i, option in ipairs(question.options or {}) do
          local detail = option.description ~= "" and (" · " .. option.description) or ""
          lines[#lines + 1] = ("%d. %s%s"):format(i, option.label, detail)
        end
        if question.multiSelect then
          lines[#lines + 1] = "*choose any number*"
        end
      elseif answer ~= nil then
        lines[#lines + 1] = "> " .. (type(answer) == "table" and table.concat(answer, ", ") or tostring(answer))
      end
    end
    if waiting then
      vim.list_extend(lines, { "", "*`a` answer · `d` dismiss*" })
    elseif item.status == "cancelled" then
      lines[#lines + 1] = "*dismissed*"
    end
    return lines
  end,
  proposed_plan = function(item)
    local lines = { "### Proposed plan", "" }
    vim.list_extend(lines, util.lines(item.planMarkdown or item.text or ""))
    return lines
  end,
  error = function(item)
    return { "### ✗ Error", "", item.message or item.text or "" }
  end,
  system_notice = function(item)
    return { "*" .. (item.text or item.message or "notice") .. "*" }
  end,
  checkpoint = function(item)
    local count = #(item.files or {})
    if count == 0 then
      return {}
    end
    return { ("◆ checkpoint (%d file%s)  — `D` to diff"):format(count, count == 1 and "" or "s") }
  end,
}

--- A buffer line cannot hold a newline; renderers pass through text the server wrote.
---@param lines string[]
local function flatten(lines)
  local flat = {}
  for _, line in ipairs(lines) do
    if line:find("[\r\n]") then
      vim.list_extend(flat, vim.split((line:gsub("\r\n?", "\n")), "\n", { plain = true }))
    else
      flat[#flat + 1] = line
    end
  end
  return flat
end

---@param view t3code.ThreadView
---@return string[] lines, { [1]: integer, [2]: integer }[] folds  command blocks, closed until opened
local function render_lines(view)
  local thread = store.threads[view.thread_id]
  local project = thread and store.projects[thread.projectId]
  local lines, folds = {}, {}
  if #view.items == 0 then
    lines[1] = "*Loading…*"
  end
  root = thread and (thread.worktreePath or (project and project.workspaceRoot)) or nil
  if view.thread_id == last_shown then
    require("t3code.ui.layout").set_cwd(root)
  end
  for _, item in ipairs(view.items) do
    local render = renderers[item.type]
    local item_lines = flatten(render and render(item) or { ("· %s"):format(item.type:gsub("_", " ")) })
    if #item_lines > 0 then
      if item.type == "command_execution" and #item_lines > 1 then
        folds[#folds + 1] = { #lines + 1, #lines + #item_lines }
      end
      vim.list_extend(lines, item_lines)
      lines[#lines + 1] = ""
    end
  end
  return lines, folds
end

--- The desktop composer, as a placeholder under the transcript: what it would send with, and the key.
---@param view t3code.ThreadView
---@param last integer the transcript's last line
---@param win integer|nil
local function composer_hint(view, last, win)
  vim.api.nvim_buf_clear_namespace(view.buf, ns, 0, -1)
  local thread = store.threads[view.thread_id]
  if not thread or last < 1 then
    return
  end
  local width = math.max(30, (win and vim.api.nvim_win_get_width(win) or 80) - 4)
  local function row(text, hl)
    local pad = math.max(0, width - 2 - vim.fn.strdisplaywidth(text))
    return { { "│ ", "FloatBorder" }, { text .. (" "):rep(pad), hl }, { " │", "FloatBorder" } }
  end
  local hint
  if thread.pendingRuntimeRequest and thread.pendingRuntimeRequest.kind == "user_input" then
    hint = "Question  ·  a answer  ·  d dismiss"
  elseif thread.pendingRuntimeRequest then
    hint = "Approval needed  ·  a accept  ·  A for session  ·  d decline"
  elseif thread.activeRunId then
    hint = "Working…  ·  i to queue a message  ·  <C-c> to stop"
  else
    hint = "Ask for follow-up changes  ·  i to write"
  end
  local chips = require("t3code.settings").summary(require("t3code").thread_settings(view.thread_id, view.chosen))
  vim.api.nvim_buf_set_extmark(view.buf, ns, last - 1, 0, {
    virt_lines = {
      { { "╭" .. ("─"):rep(width) .. "╮", "FloatBorder" } },
      row(hint, thread.pendingRuntimeRequest and "WarningMsg" or "Comment"),
      row(chips, "Special"),
      { { "╰" .. ("─"):rep(width) .. "╯", "FloatBorder" } },
    },
  })
end

---@param view t3code.ThreadView
local function render(view)
  if not vim.api.nvim_buf_is_valid(view.buf) then
    return
  end
  local lines, folds = render_lines(view)
  view.folds = folds
  local thread = store.threads[view.thread_id]
  local name = ("t3code://%s [%s]"):format(((thread and thread.title) or "thread"):gsub("[/\n]", " "), view.thread_id:sub(-6))
  if vim.api.nvim_buf_get_name(view.buf) ~= name then
    pcall(vim.api.nvim_buf_set_name, view.buf, name)
  end
  local wins = vim.fn.win_findbuf(view.buf)
  -- Follow the stream only for windows already at the end.
  local following = {}
  local count = vim.api.nvim_buf_line_count(view.buf)
  for _, win in ipairs(wins) do
    following[win] = vim.api.nvim_win_get_cursor(win)[1] >= count - 1
  end
  -- Replace only the lines that changed: rewriting the whole buffer on every streamed delta makes
  -- the viewport jump, even for the text above the change.
  local old = vim.api.nvim_buf_get_lines(view.buf, 0, -1, false)
  local first = 0
  while first < #old and first < #lines and old[first + 1] == lines[first + 1] do
    first = first + 1
  end
  local old_end, new_end = #old, #lines
  while old_end > first and new_end > first and old[old_end] == lines[new_end] do
    old_end, new_end = old_end - 1, new_end - 1
  end
  vim.bo[view.buf].modifiable = true
  if old_end > first or new_end > first then
    vim.api.nvim_buf_set_lines(view.buf, first, old_end, false, vim.list_slice(lines, first + 1, new_end))
  end
  vim.bo[view.buf].modifiable = false
  vim.bo[view.buf].modified = false
  composer_hint(view, #lines, wins[1])
  for _, win in ipairs(wins) do
    if following[win] then
      vim.api.nvim_win_set_cursor(win, { #lines, 0 })
    end
  end
end

---@param view t3code.ThreadView
local function schedule_render(view)
  if view.render_timer then
    return
  end
  local timer = assert(vim.uv.new_timer())
  view.render_timer = timer
  timer:start(
    RENDER_MS,
    0,
    vim.schedule_wrap(function()
      timer:close()
      view.render_timer = nil
      render(view)
    end)
  )
end

---@param view t3code.ThreadView
local function set_projection(view, projection)
  view.projection = projection
  view.items, view.index = {}, {}
  local visible = vim.deepcopy(projection.visibleTurnItems or {})
  table.sort(visible, function(a, b)
    return a.position < b.position
  end)
  local source = #visible > 0 and vim.tbl_map(function(entry)
    return entry.item
  end, visible) or projection.turnItems or {}
  for _, item in ipairs(source) do
    view.items[#view.items + 1] = item
    view.index[item.id] = #view.items
  end
end

---@param view t3code.ThreadView
local function refetch(view)
  if view.refetch_timer then
    return
  end
  local timer = assert(vim.uv.new_timer())
  view.refetch_timer = timer
  timer:start(
    REFETCH_MS,
    0,
    vim.schedule_wrap(function()
      timer:close()
      view.refetch_timer = nil
      require("t3code").request("orchestration.getThreadProjection", { threadId = view.thread_id }, function(err, projection)
        if not err and views[view.thread_id] == view then
          set_projection(view, projection)
          schedule_render(view)
        end
      end)
    end)
  )
end

---@param view t3code.ThreadView
---@param item table OrchestrationV2ThreadStreamItem
local function on_stream_item(view, item)
  if item.kind == "snapshot" then
    set_projection(view, item.projection)
    view.sequence = item.snapshotSequence
  elseif item.kind == "event" then
    view.sequence = item.sequence
    local event = item.event
    if event.type == "turn-item.updated" and event.payload then
      local at = view.index[event.payload.id]
      if at then
        view.items[at] = event.payload
      else
        view.items[#view.items + 1] = event.payload
        view.index[event.payload.id] = #view.items
      end
    else
      -- Runs, checkpoints, and requests change what the projection shows; ask for it whole.
      refetch(view)
    end
  elseif item.kind == "unknown-event" then
    view.sequence = item.sequence
    return
  end
  schedule_render(view)
end

local function current_view(buf)
  buf = buf or vim.api.nvim_get_current_buf()
  for _, view in pairs(views) do
    if view.buf == buf then
      return view
    end
  end
end

--- A scratch split for writing a message; `<C-s>` or `:w` sends it. With `settings`, the winbar shows
--- the model, access, and plan state, and `gm` `gM` `gP` change them.
---@param opts { title: string, on_send: fun(text: string, images: t3code.Attachment[]), settings: { get: fun(): t3code.Settings, set: fun(field: string, value: any) }|nil, text: string[]|nil, cwd: string|nil }
function M.compose(opts)
  -- What `@` searches and whose commands `/` offers: this thread's, unless the caller says otherwise.
  local for_thread = store.threads[M.current_thread_id() or ""]
  local for_project = for_thread and store.projects[for_thread.projectId]
  -- Opened from the sidebar this splits a window whose buffer is fixed; the composer needs its own.
  local origin = vim.api.nvim_get_current_win()
  vim.cmd("botright 8split")
  vim.wo.winfixbuf = false
  vim.wo.winfixwidth = false
  vim.wo.cursorline = false
  vim.wo.wrap = true
  vim.cmd("enew")
  local buf = vim.api.nvim_get_current_buf()
  vim.bo[buf].buftype = "acwrite"
  vim.bo[buf].bufhidden = "wipe"
  vim.bo[buf].filetype = "markdown"
  vim.api.nvim_buf_set_name(buf, "t3code://compose/" .. util.uuid():sub(1, 8))
  local win = vim.api.nvim_get_current_win()
  local images = {} ---@type t3code.Attachment[]
  local function winbar()
    if not vim.api.nvim_win_is_valid(win) then
      return
    end
    local chips = opts.settings and ("%%#Comment#  ·  %%#Special#%s"):format(require("t3code.settings").summary(opts.settings.get(), true)) or ""
    local count = #images > 0 and ("%%#DiagnosticInfo#  󰋩 %d"):format(#images) or ""
    vim.wo[win].winbar = ("%%#Title# %s%s%s%%=%%#Comment#%s "):format(
      (opts.title:gsub("%%", "%%%%")),
      chips,
      count,
      opts.settings and "<C-s> send · <C-v> image · gm gM gP · q cancel" or "<C-s> send · <C-v> image · q cancel"
    )
  end
  winbar()
  if opts.settings then
    local settings = require("t3code.settings")
    settings.load(winbar)
    settings.map_controls(buf, "g", opts.settings.get, function(field, value)
      opts.settings.set(field, value)
      winbar()
    end)
  end
  require("t3code.lsp").attach(buf, {
    cwd = function()
      return opts.cwd or (for_thread and (for_thread.worktreePath or (for_project and for_project.workspaceRoot))) or vim.fn.getcwd()
    end,
    instance_id = function()
      local model = opts.settings and opts.settings.get().model
      return (model and model.instanceId) or (for_thread and for_thread.providerInstanceId) or nil
    end,
    model = opts.settings and function()
      local settings = require("t3code.settings")
      settings.pick_model(opts.settings.get().model, function(selection)
        opts.settings.set("model", selection)
        winbar()
      end)
    end or nil,
  })
  local function attach(attachment, err)
    if not attachment then
      return vim.notify("t3code: " .. err, vim.log.levels.WARN)
    end
    images[#images + 1] = attachment
    -- As Claude Code does: the prompt names the image, and the order ties it to the attachment.
    vim.api.nvim_put({ ("[Image #%d]"):format(#images) }, "c", false, true)
    winbar()
  end
  local function dismiss()
    vim.cmd("stopinsert")
    vim.cmd("close")
    if vim.api.nvim_win_is_valid(origin) then
      vim.api.nvim_set_current_win(origin)
    end
  end
  local function send()
    local text = vim.trim(table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n"))
    if text == "" then
      return vim.notify("t3code: nothing to send", vim.log.levels.INFO)
    end
    vim.bo[buf].modified = false
    dismiss()
    opts.on_send(text, images)
  end
  -- Moving away from an empty composer closes it; one with text or an image stays. A picker opened
  -- from the composer is a floating window and does not count as leaving.
  vim.api.nvim_create_autocmd("WinLeave", {
    buffer = buf,
    callback = function()
      vim.schedule(function()
        if not vim.api.nvim_win_is_valid(win) or vim.api.nvim_win_get_buf(win) ~= buf then
          return
        end
        local into = vim.api.nvim_get_current_win()
        if into == win or vim.api.nvim_win_get_config(into).relative ~= "" then
          return
        end
        local blank = vim.trim(table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n")) == ""
        if blank and #images == 0 and #vim.api.nvim_tabpage_list_wins(0) > 1 then
          vim.api.nvim_win_close(win, true)
        end
      end)
    end,
  })
  vim.api.nvim_create_autocmd("BufWriteCmd", { buffer = buf, callback = send })
  vim.keymap.set({ "n", "i" }, "<C-s>", send, { buffer = buf, desc = "Send to T3 Code" })
  vim.keymap.set("n", "q", function()
    vim.bo[buf].modified = false
    require("t3code.attachments").discard(images)
    dismiss()
  end, { buffer = buf, desc = "Cancel" })
  vim.keymap.set({ "n", "i" }, "<C-v>", function()
    attach(require("t3code.attachments").from_clipboard())
  end, { buffer = buf, desc = "Attach the clipboard's image" })
  vim.keymap.set("n", "ga", function()
    vim.ui.input({ prompt = "Image file: ", completion = "file" }, function(path)
      if path and path ~= "" then
        attach(require("t3code.attachments").from_file(path))
      end
    end)
  end, { buffer = buf, desc = "Attach an image file" })
  if opts.text then
    vim.api.nvim_buf_set_lines(buf, 0, -1, false, opts.text)
    vim.api.nvim_win_set_cursor(win, { #opts.text, 0 })
  end
  vim.cmd("startinsert")
end

---@param view t3code.ThreadView
local function set_keymaps(view)
  local t3 = require("t3code")
  local function map(lhs, fn, desc)
    vim.keymap.set("n", lhs, fn, { buffer = view.buf, nowait = true, desc = "T3: " .. desc })
  end
  local function thread_settings()
    return M.controls(view.thread_id)
  end
  local function compose()
    M.compose({
      title = (store.threads[view.thread_id] or {}).title or "Message",
      settings = thread_settings(),
      on_send = function(text, images)
        t3.with_attachments(images, function(attachments)
          t3.send(view.thread_id, text, nil, attachments)
        end)
      end,
    })
  end
  local controls = thread_settings()
  require("t3code.settings").map_controls(view.buf, "", controls.get, controls.set)
  map("i", compose, "write a message")
  map("<CR>", compose, "write a message")
  map("q", function()
    if not require("t3code.ui.layout").focus_sidebar() then
      vim.cmd("close")
    end
  end, "back to the sidebar")
  map("<C-c>", function()
    t3.interrupt(view.thread_id)
  end, "interrupt the run")
  map("a", function()
    if require("t3code.questions").pending(view.thread_id) then
      require("t3code.questions").answer(view.thread_id)
    else
      t3.respond(view.thread_id, "accept")
    end
  end, "answer the question / accept the pending request")
  map("A", function()
    t3.respond(view.thread_id, "acceptForSession")
  end, "accept for the session")
  map("d", function()
    if require("t3code.questions").pending(view.thread_id) then
      t3.dismiss_question(view.thread_id)
    else
      t3.respond(view.thread_id, "decline")
    end
  end, "dismiss the question / decline the pending request")
  map("D", function()
    t3.diff(view.thread_id)
  end, "pick which changes to review in diffview")
  map("gD", function()
    t3.diff(view.thread_id, { whole = true })
  end, "review everything the thread changed in diffview")
  map("gH", function()
    require("t3code.diff").history(view.thread_id)
  end, "file history in diffview")
  require("t3code.organize").map(view.buf, function()
    return view.thread_id
  end)
  map("gp", function()
    require("t3code.github").open_pr(view.thread_id)
  end, "open the linked pull request in octo.nvim")
  map("gr", function()
    require("t3code.jj").choose_revset(view.thread_id)
  end, "set the thread's jj revset")
  map("r", function()
    refetch(view)
    require("t3code.ui.context").refresh()
  end, "refresh")
  map("gf", function()
    -- A path in the transcript is relative to the checkout the thread works in.
    local thread = store.threads[view.thread_id]
    local base = thread and require("t3code.jj").cwd(thread)
    local name = vim.fn.expand("<cfile>")
    local path = base and name ~= "" and vim.fs.joinpath(base, name)
    if path and vim.uv.fs_stat(path) then
      require("t3code.util").open_file(path)
    else
      vim.notify("t3code: no file " .. name .. " in this thread's checkout", vim.log.levels.INFO)
    end
  end, "open the file under the cursor in its repository")
  map("gc", function()
    require("t3code.ui.layout").toggle_context()
  end, "show or hide the thread panel")
  map("<Tab>", function()
    require("t3code.ui.layout").focus_context()
  end, "focus the thread panel")
end

--- Command blocks are folded until opened (`za`): the agent runs many, and the answer is what you read.
---@param lnum integer
function M.foldexpr(lnum)
  local view = current_view(vim.api.nvim_get_current_buf())
  for _, fold in ipairs(view and view.folds or {}) do
    if lnum == fold[1] then
      return ">1"
    elseif lnum > fold[1] and lnum <= fold[2] then
      return "1"
    end
  end
  return "0"
end

function M.foldtext()
  local command = vim.fn.getline(vim.v.foldstart):gsub("^> ", ""):gsub("%s*▍$", "")
  local hidden = vim.v.foldend - vim.v.foldstart
  local exit = vim.fn.getline(vim.v.foldend):match("^> %*exit (%d+)%*$")
  return ("▸ %s  (%d line%s%s)"):format(command, hidden, hidden == 1 and "" or "s", exit and (", exit " .. exit) or "")
end

--- The content window's winbar: which thread this is, how it is doing, and the keys that apply.
function M.winbar()
  -- A %{} item runs with the window being drawn as the current one.
  local view = current_view(vim.api.nvim_get_current_buf())
  if not view then
    return "%#Title# T3 Code"
  end
  local thread = store.threads[view.thread_id]
  local title = ((thread and thread.title) or view.thread_id):gsub("%%", "%%%%")
  local status = thread and thread.status or "loading"
  local icon = require("t3code.pickers").STATUS_ICON[status] or "·"
  local request = thread and thread.pendingRuntimeRequest
  local keys = (request and request.kind == "user_input") and "a answer · d dismiss · <C-c> stop"
    or request and "a accept · A session · d decline · <C-c> stop"
    or "i write · m M P settings · D changes · q back"
  local chips = thread and require("t3code.settings").summary(require("t3code").thread_settings(view.thread_id, view.chosen), true) or ""
  return "%#Title# " .. icon .. " " .. title .. " %#Comment#· " .. status .. (thread and thread.branch and ("  " .. thread.branch:gsub("%%", "%%%%")) or "") .. "  %#Special#" .. chips .. "%#Comment#%=  " .. keys:gsub("%%", "%%%%") .. " "
end

---@param thread_id string
function M.open(thread_id)
  local t3 = require("t3code")
  local layout = require("t3code.ui.layout")
  local function show(buf)
    local _, previous = layout.show(buf)
    last_shown = thread_id
    local thread = store.threads[thread_id]
    local project = thread and store.projects[thread.projectId]
    layout.set_cwd(thread and (thread.worktreePath or (project and project.workspaceRoot)) or nil)
    require("t3code.ui.context").set_thread(thread_id)
    vim.wo.wrap = true
    vim.wo.linebreak = true
    vim.wo.conceallevel = 2
    vim.wo.foldmethod = "expr"
    vim.wo.foldexpr = "v:lua.require('t3code.ui.thread').foldexpr(v:lnum)"
    vim.wo.foldtext = "v:lua.require('t3code.ui.thread').foldtext()"
    vim.wo.foldlevel = 0
    vim.wo.foldenable = true
    -- One thread stream at a time: the thread this replaced no longer needs its subscription.
    if previous ~= buf and current_view(previous) then
      vim.api.nvim_buf_delete(previous, { force = true })
    end
  end

  local existing = views[thread_id]
  if existing and vim.api.nvim_buf_is_valid(existing.buf) then
    return show(existing.buf)
  end
  local client, err = t3.client()
  if not client then
    return vim.notify("t3code: " .. err, vim.log.levels.ERROR)
  end
  require("t3code.settings").load(function()
    vim.cmd("redrawstatus!")
  end)

  local buf = vim.api.nvim_create_buf(true, true)
  show(buf)
  vim.api.nvim_buf_set_name(buf, "t3code://thread/" .. thread_id)
  vim.bo[buf].buftype = "nofile"
  vim.bo[buf].bufhidden = "hide"
  vim.bo[buf].swapfile = false
  vim.bo[buf].filetype = "markdown"
  vim.bo[buf].modifiable = false
  if require("t3code.attachments").can_display() then
    require("t3code.attachments").attach(buf, t3.config.image_size or { width = 40, height = 12 })
  end

  ---@type t3code.ThreadView
  local view = { thread_id = thread_id, buf = buf, items = {}, index = {}, chosen = {} }
  views[thread_id] = view
  set_keymaps(view)
  render(view)

  view.stream = client:stream("orchestration.subscribeThread", function()
    -- Resume from the cursor after a reconnect; the first call has none and gets a snapshot.
    return { threadId = thread_id, afterSequence = view.sequence }
  end, {
    on_item = function(item)
      on_stream_item(view, item)
    end,
    on_reset = function()
      view.items, view.index, view.sequence = {}, {}, nil
    end,
    on_end = function(stream_err)
      if stream_err then
        vim.notify("t3code: thread stream ended: " .. stream_err.message, vim.log.levels.WARN)
      end
    end,
  })
  store.on_change(function()
    if views[thread_id] == view then
      schedule_render(view)
      require("t3code.ui.context").on_store_change()
    end
  end)
  vim.api.nvim_create_autocmd("BufWipeout", {
    buffer = buf,
    once = true,
    callback = function()
      if view.stream then
        view.stream.cancel()
      end
      views[thread_id] = nil
    end,
  })
end

--- A thread's turn items in display order, as the stream last reported them.
---@param thread_id string
---@return table[]
function M.items(thread_id)
  local view = views[thread_id]
  return view and view.items or {}
end

function M.current_thread_id()
  local view = current_view()
  if view then
    return view.thread_id
  end
  -- From the sidebar or a picker, the thread beside it is the one meant.
  return last_shown and views[last_shown] and last_shown or nil
end

--- Reads and changes a thread's model, access, and Plan state. A choice shows at once and clears
--- when the thread shell catches up.
---@param thread_id string
---@return { get: fun(): t3code.Settings, set: fun(field: string, value: any) }
function M.controls(thread_id)
  local t3 = require("t3code")
  local function chosen()
    local view = views[thread_id]
    return view and view.chosen or {}
  end
  return {
    get = function()
      return t3.thread_settings(thread_id, chosen())
    end,
    set = function(field, value)
      local pending = chosen()
      pending[field] = value
      t3.set_thread_setting(thread_id, field, value, function(err)
        if err then
          pending[field] = nil
        end
        vim.cmd("redrawstatus!")
      end)
    end,
  }
end

--- The thread's checkpoints, newest last, as the stream last reported them.
---@param thread_id string
function M.projection(thread_id)
  local view = views[thread_id]
  return view and view.projection
end

--- Starts a thread: the given project, else the one containing the cwd, else ask.
--- Then choose where it runs and write the prompt.
---@param project table|nil
---@param opts { ask: boolean? }?  ask: choose where the thread runs even when the project says
function M.new(project, opts)
  local pickers = require("t3code.pickers")
  local function start(chosen)
    local t3 = require("t3code")
    local draft = t3.draft_settings(chosen)
    require("t3code.workspace").choose(chosen, function(strategy)
      M.compose({
        title = "New thread in " .. chosen.title,
        cwd = chosen.workspaceRoot,
        settings = {
          get = function()
            return draft
          end,
          set = function(field, value)
            draft[field] = value
          end,
        },
        on_send = function(text, images)
          t3.with_attachments(images, function(attachments)
            t3.launch(chosen, text, M.open, strategy, draft, attachments)
          end)
        end,
      })
    end, opts)
  end
  pickers.when_ready(function()
    project = project or store.project_for_path(vim.fn.getcwd())
    if project then
      return start(project)
    end
    pickers.projects(start)
  end)
end

return M
