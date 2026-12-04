-- The command palette: every action the plugin has in one picker. Actions on a thread appear only
-- when there is one open beside the sidebar or in the current window.
local store = require("t3code.store")

local M = {}

---@class t3code.Command
---@field id? string
---@field label string
---@field run fun()
---@field when? fun(thread_id: string|nil, thread: table|nil): boolean

local function thread_ui()
  return require("t3code.ui.thread")
end

---@return t3code.Command[]
local function commands()
  local t3 = require("t3code")
  local settings = require("t3code.settings")
  local function controls(id)
    return thread_ui().controls(id)
  end
  local function approval_pending(_, thread)
    local request = thread and thread.pendingRuntimeRequest
    return request ~= nil and request.kind ~= "user_input"
  end
  local function question_pending(_, thread)
    local request = thread and thread.pendingRuntimeRequest
    return request ~= nil and request.kind == "user_input"
  end
  local function has_thread(id)
    return id ~= nil
  end
  local function jj_capable(id, thread)
    return id ~= nil and thread ~= nil
  end

  return {
    { id = "threads", label = "Threads: open…", run = function() t3.threads() end },
    { id = "search", label = "Threads: search messages…", run = function() t3.search() end },
    { id = "archived", label = "Threads: archived…", run = function() require("t3code.pickers").threads({ archived = true }) end },
    { id = "new", label = "New thread", run = function() t3.new_thread() end },
    { id = "new-ask", label = "New thread: choose where it runs", run = function() t3.new_thread(nil, { ask = true }) end },
    { id = "sidebar", label = "Sidebar: show or hide the T3 Code tab", run = function() t3.sidebar() end },

    { id = "write", label = "Message: write…", when = has_thread, run = function()
      local id = thread_ui().current_thread_id()
      thread_ui().compose({
        title = (store.threads[id] or {}).title or "Message",
        settings = controls(id),
        on_send = function(text, images)
          t3.with_attachments(images, function(attachments)
            t3.send(id, text, nil, attachments)
          end)
        end,
      })
    end },
    { id = "stop", label = "Run: stop", when = function(_, thread) return thread ~= nil and thread.activeRunId ~= nil end, run = function()
      t3.interrupt(thread_ui().current_thread_id())
    end },
    { id = "settle", label = "Thread: settle or unsettle", when = has_thread, run = function() require("t3code.organize").settle(thread_ui().current_thread_id()) end },
    { id = "snooze", label = "Thread: snooze or wake", when = has_thread, run = function() require("t3code.organize").snooze(thread_ui().current_thread_id()) end },
    { id = "pin", label = "Thread: pin or unpin", when = has_thread, run = function() require("t3code.organize").pin(thread_ui().current_thread_id()) end },
    { id = "archive", label = "Thread: archive or unarchive", when = has_thread, run = function() require("t3code.organize").archive(thread_ui().current_thread_id()) end },
    { id = "answer", label = "Question: answer…", when = question_pending, run = function()
      require("t3code.questions").answer(thread_ui().current_thread_id())
    end },
    { label = "Question: dismiss", when = question_pending, run = function()
      t3.dismiss_question(thread_ui().current_thread_id())
    end },
    { label = "Approval: accept", when = approval_pending, run = function()
      t3.respond(thread_ui().current_thread_id(), "accept")
    end },
    { label = "Approval: accept for the session", when = approval_pending, run = function()
      t3.respond(thread_ui().current_thread_id(), "acceptForSession")
    end },
    { label = "Approval: decline", when = approval_pending, run = function()
      t3.respond(thread_ui().current_thread_id(), "decline")
    end },

    { id = "model", label = "Model: change…", when = has_thread, run = function()
      local c = controls(thread_ui().current_thread_id())
      settings.pick_model(c.get().model, function(selection) c.set("model", selection) end)
    end },
    { id = "access", label = "Access: change…", when = has_thread, run = function()
      local c = controls(thread_ui().current_thread_id())
      settings.pick_runtime_mode(c.get().runtime_mode, c.get().model, function(mode) c.set("runtime_mode", mode) end)
    end },
    { id = "plan", label = "Plan mode: toggle", when = has_thread, run = function()
      local c = controls(thread_ui().current_thread_id())
      c.set("interaction_mode", c.get().interaction_mode == "plan" and "default" or "plan")
    end },

    { id = "diff", label = "Changes: review…", when = has_thread, run = function() t3.diff(thread_ui().current_thread_id()) end },
    { id = "diff-all", label = "Changes: review everything the thread changed", when = has_thread, run = function()
      t3.diff(thread_ui().current_thread_id(), { whole = true })
    end },
    { id = "history", label = "Changes: file history", when = has_thread, run = function() require("t3code.diff").history(thread_ui().current_thread_id()) end },
    { id = "revset", label = "Revset: choose…", when = jj_capable, run = function() require("t3code.jj").choose_revset(thread_ui().current_thread_id()) end },
    { id = "pr", label = "Pull request: open in octo.nvim", when = has_thread, run = function() require("t3code.github").open_pr(thread_ui().current_thread_id()) end },
    { id = "panel", label = "Thread panel: show or hide", when = has_thread, run = function() require("t3code.ui.layout").toggle_context() end },

    { id = "restart", label = "Connection: restart", run = function() t3.stop() end },
  }
end

--- Runs one palette action by id, for keymaps. Thread actions say so when no thread is open.
---@param id string
function M.run(id)
  if id == "palette" then
    return M.open()
  end
  require("t3code.pickers").when_ready(function()
    local thread_id = thread_ui().current_thread_id()
    local thread = thread_id and store.threads[thread_id]
    for _, command in ipairs(commands()) do
      if command.id == id then
        if command.when and not command.when(thread_id, thread) then
          return vim.notify("t3code: open a thread first", vim.log.levels.INFO)
        end
        return command.run()
      end
    end
  end)
end

--- Starts a message in the open thread containing the visual selection (or the current line) with
--- its file and line range, for `<leader>as`.
---@param visual boolean
function M.send_context(visual)
  local id = thread_ui().current_thread_id()
  if not id then
    return vim.notify("t3code: open a thread first", vim.log.levels.INFO)
  end
  local buf = vim.api.nvim_get_current_buf()
  local first, last
  if visual then
    first, last = vim.fn.line("v"), vim.fn.line(".")
    if first > last then
      first, last = last, first
    end
    vim.cmd("normal! \27")
  else
    first, last = vim.fn.line("."), vim.fn.line(".")
  end
  local name = vim.api.nvim_buf_get_name(buf)
  local lines = vim.api.nvim_buf_get_lines(buf, first - 1, last, false)
  local root = require("t3code.util").repo_root(name)
  local path = name ~= "" and (root and vim.fs.relpath and vim.fs.relpath(root, name) or vim.fn.fnamemodify(name, ":~")) or "buffer"
  local range = first == last and tostring(first) or ("%d-%d"):format(first, last)
  local text = { ("%s:%s"):format(path, range), "", "```" .. vim.bo[buf].filetype }
  vim.list_extend(text, lines)
  vim.list_extend(text, { "```", "", "" })
  local c = thread_ui().controls(id)
  thread_ui().compose({
    title = (store.threads[id] or {}).title or "Message",
    settings = c,
    text = text,
    on_send = function(body, images)
      require("t3code").with_attachments(images, function(attachments)
        require("t3code").send(id, body, nil, attachments)
      end)
    end,
  })
end

function M.open()
  require("t3code.pickers").when_ready(function()
    local id = thread_ui().current_thread_id()
    local thread = id and store.threads[id]
    local items = {}
    for _, command in ipairs(commands()) do
      if not command.when or command.when(id, thread) then
        items[#items + 1] = { label = command.label, value = command.run }
      end
    end
    local title = thread and ("T3 commands · " .. thread.title) or "T3 commands"
    require("t3code.pickers").pick({
      title = title,
      items = items,
      on_select = function(run)
        run()
      end,
    })
  end)
end

return M
