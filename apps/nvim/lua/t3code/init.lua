---@class t3code.Config
---@field origin string|nil   http://127.0.0.1:<port>; default: read from the server's runtime state
---@field home string|nil     T3 Code data directory; default $T3CODE_HOME or ~/.t3
---@field token string|nil    bearer token; default: cached, else minted with `token_cmd`
---@field token_cmd string[]|nil  command that prints a bearer token
---@field picker "auto"|"snacks"|"fzf-lua"|"select"
---@field model { instanceId: string, model: string }|nil model for new threads; default: the project's, else the latest thread's
---@field workspace "project"|"ask"|"root"|"worktree" where a new thread runs; "project" follows the project's own setting
---@field context boolean|nil show the thread panel (host, branch, PR, changes) at the right; default true
---@field image_size { width: integer, height: integer }|nil largest an attached image is drawn, in cells; default 40x12
---@field runtime_mode "approval-required"|"auto-accept-edits"|"auto"|"full-access" new threads

local discover = require("t3code.discover")
local rpc = require("t3code.rpc")
local store = require("t3code.store")
local util = require("t3code.util")

local M = {}

---@type t3code.Config
M.config = {
  picker = "auto",
  workspace = "project",
  -- Not the server's own default (full-access): a thread started from an editor should ask first.
  runtime_mode = "approval-required",
}

local client ---@type t3code.RpcClient|nil
local shell_stream
local last_status

---@param opts t3code.Config|nil
function M.setup(opts)
  M.config = vim.tbl_deep_extend("force", M.config, opts or {})
end

local function on_status(status, detail)
  if status == last_status then
    return
  end
  last_status = status
  if status == "unauthorized" then
    vim.notify("t3code: not signed in: " .. (detail or ""), vim.log.levels.ERROR)
  elseif status == "disconnected" and detail then
    vim.notify("t3code: disconnected (" .. detail .. "); retrying", vim.log.levels.WARN)
  end
end

--- The connected-on-demand RPC client, or nil and a reason when no server is running.
---@return t3code.RpcClient|nil, string|nil
function M.client()
  if client then
    return client
  end
  local server, err = discover.server(M.config)
  if not server then
    return nil, err
  end
  client = rpc.new({
    host = server.host,
    port = server.port,
    token = function(cb, fresh)
      discover.token(M.config, cb, fresh)
    end,
    on_status = on_status,
  })
  shell_stream = client:stream("orchestration.subscribeShell", function()
    return { requestCompletionMarker = true }
  end, {
    on_item = store.apply,
    on_reset = store.reset,
  })
  return client
end

function M.status()
  return client and client.status or "idle"
end

function M.stop()
  if client then
    client:stop()
  end
  client, shell_stream, last_status = nil, nil, nil
  store.reset()
end

---@param tag string
---@param payload table
---@param cb fun(err: t3code.RpcError|nil, value: any)
function M.request(tag, payload, cb)
  local c, err = M.client()
  if not c then
    return cb({ message = err or "no T3 Code server" })
  end
  c:request(tag, payload, cb)
end

---@param command table an OrchestrationV2Command without commandId
---@param cb fun(err: t3code.RpcError|nil, value: any)?
function M.dispatch(command, cb)
  command.commandId = util.uuid()
  M.request("orchestration.dispatchCommand", command, function(err, value)
    if err then
      vim.notify("t3code: " .. err.message, vim.log.levels.ERROR)
    end
    if cb then
      cb(err, value)
    end
  end)
end

--- Uploads the composer's images, if any, then calls `fn` with the descriptors a message carries.
---@param pending t3code.Attachment[]|nil
---@param fn fun(attachments: table[])
function M.with_attachments(pending, fn)
  if not pending or #pending == 0 then
    return fn({})
  end
  require("t3code.attachments").upload(pending, function(err, attachments)
    if err then
      return vim.notify("t3code: " .. err, vim.log.levels.ERROR)
    end
    fn(attachments)
  end)
end

---@param thread_id string
---@param text string
---@param cb fun(err: table|nil, value: any)?
---@param attachments table[]|nil uploaded descriptors from `with_attachments`
function M.send(thread_id, text, cb, attachments)
  M.dispatch({
    type = "message.dispatch",
    threadId = thread_id,
    messageId = util.uuid(),
    text = text,
    attachments = attachments or {},
    createdBy = "user",
    -- The contract has no editor source; "web" is the nearest human-driven one.
    creationSource = "web",
    -- What the web client sends: "auto" lets the server start, queue, or steer by the thread's state.
    deliveryIntent = "auto",
    dispatchMode = { type = "start_immediately" },
  }, cb)
end

--- The model for a new thread: configured, else the project's default, else what its latest thread
--- used, else what the latest thread anywhere used. Projects often have no default of their own.
---@param project table
---@return table|nil
function M.model_for(project)
  if M.config.model then
    return M.config.model
  end
  if project.defaultModelSelection then
    return project.defaultModelSelection
  end
  for _, threads in ipairs({ store.list({ project_id = project.id }), store.list() }) do
    for _, thread in ipairs(threads) do
      if thread.modelSelection then
        return thread.modelSelection
      end
    end
  end
end

--- What a new thread in `project` starts with, for the composer to show and change.
---@param project table
---@return t3code.Settings
function M.draft_settings(project)
  return {
    model = M.model_for(project),
    runtime_mode = M.config.runtime_mode,
    interaction_mode = "default",
  }
end

--- A thread's current settings, from its shell.
---@param thread_id string
---@param chosen table<string, any>|nil picked but not yet applied; dropped once the shell agrees
---@return t3code.Settings
function M.thread_settings(thread_id, chosen)
  local thread = store.threads[thread_id] or {}
  local current = {
    model = thread.modelSelection,
    runtime_mode = thread.runtimeMode,
    interaction_mode = thread.interactionMode or "default",
  }
  for field, value in pairs(chosen or {}) do
    if vim.deep_equal(current[field], value) then
      chosen[field] = nil
    else
      current[field] = value
    end
  end
  return current
end

local SETTING_COMMANDS = {
  model = { type = "thread.model-selection.set", key = "modelSelection" },
  runtime_mode = { type = "thread.runtime-mode.set", key = "runtimeMode" },
  interaction_mode = { type = "thread.interaction-mode.set", key = "interactionMode" },
}

---@param thread_id string
---@param field "model"|"runtime_mode"|"interaction_mode"
---@param value any
function M.set_thread_setting(thread_id, field, value, cb)
  local command = SETTING_COMMANDS[field]
  M.dispatch({ type = command.type, threadId = thread_id, [command.key] = value }, cb)
end

---@param project table a project shell from the store
---@param text string
---@param cb fun(thread_id: string)?
---@param strategy table|nil workspace strategy; default: the project's own checkout
---@param settings t3code.Settings|nil what the composer chose; default: `draft_settings`
---@param attachments table[]|nil uploaded descriptors from `with_attachments`
function M.launch(project, text, cb, strategy, settings, attachments)
  settings = settings or M.draft_settings(project)
  local model = settings.model
  if not model then
    return vim.notify(
      ("t3code: no model for %s; set `model` in setup() or start a thread in T3 Code first"):format(project.title),
      vim.log.levels.ERROR
    )
  end
  local title = vim.trim(vim.split(text, "\n", { plain = true })[1] or "")
  M.request("orchestration.launchThread", {
    commandId = util.uuid(),
    creationSource = "web",
    projectId = project.id,
    title = title ~= "" and title:sub(1, 80) or "New thread",
    generateTitle = true,
    modelSelection = model,
    runtimeMode = settings.runtime_mode,
    interactionMode = settings.interaction_mode,
    workspaceStrategy = strategy or { type = "root" },
    initialMessage = { text = text, attachments = attachments or {} },
  }, function(err, result)
    if err then
      return vim.notify("t3code: " .. err.message, vim.log.levels.ERROR)
    end
    if cb then
      cb(result.threadId)
    end
  end)
end

---@param thread_id string
function M.interrupt(thread_id)
  local thread = store.threads[thread_id]
  if not thread or not thread.activeRunId then
    return vim.notify("t3code: nothing is running in this thread", vim.log.levels.INFO)
  end
  M.dispatch({ type = "run.interrupt", threadId = thread_id, runId = thread.activeRunId })
end

---@param decision "accept"|"acceptForSession"|"decline"|"cancel"
function M.respond(thread_id, decision)
  local thread = store.threads[thread_id]
  local pending = thread and thread.pendingRuntimeRequest
  if not pending then
    return vim.notify("t3code: no pending request in this thread", vim.log.levels.INFO)
  end
  if pending.kind == "user_input" then
    return vim.notify("t3code: the agent asked a question; answer it (a) or dismiss it (d)", vim.log.levels.INFO)
  end
  M.dispatch({
    type = "runtime-request.respond",
    threadId = thread_id,
    requestId = pending.id,
    decision = decision,
  })
end

--- Sends the answers to a question: question id -> a string, or a list of strings when several
--- options may be chosen.
---@param answers table<string, string|string[]>
function M.answer(thread_id, request_id, answers)
  M.dispatch({
    type = "runtime-request.respond",
    threadId = thread_id,
    requestId = request_id,
    answers = answers,
  })
end

--- Drops the pending question without answering it.
function M.dismiss_question(thread_id)
  local request = require("t3code.questions").pending(thread_id)
  if not request then
    return vim.notify("t3code: no question is waiting in this thread", vim.log.levels.INFO)
  end
  M.dispatch({ type = "thread.user-input.dismiss", threadId = thread_id, requestId = request.id })
end

function M.open(thread_id)
  require("t3code.ui.thread").open(thread_id)
end

function M.threads()
  require("t3code.pickers").threads()
end

function M.search(query)
  require("t3code.pickers").search(query)
end

function M.new_thread(project, opts)
  require("t3code.ui.thread").new(project, opts)
end

function M.sidebar()
  require("t3code.ui.sidebar").toggle()
end

---@param opts { whole: boolean? }?
function M.diff(thread_id, opts)
  require("t3code.diff").open(thread_id, opts)
end

return M
