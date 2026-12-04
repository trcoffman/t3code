-- Completion for the composer, served by a small language server that runs inside Neovim. Any
-- completion plugin that reads LSP completions (blink.cmp, nvim-cmp, `vim.lsp.completion`) then
-- offers what the desktop composer's menus do:
--   /name   the provider's slash commands and `/model`; skills the provider lists as commands
--   $name   the provider's skills
--   @path   files and directories of the thread's checkout, searched by the server
local M = {}

local KIND = { Function = 3, Keyword = 14, File = 17, Folder = 19, Module = 9 }

---@class t3code.CompletionContext
---@field cwd fun(): string|nil   where `@` searches
---@field instance_id fun(): string|nil   whose commands and skills are offered
---@field model fun()|nil   what `/model` does

---@type table<integer, t3code.CompletionContext>
local contexts = {}

local function context_for_uri(uri)
  local ok, buf = pcall(vim.uri_to_bufnr, uri)
  return ok and contexts[buf] or nil, buf
end

--- The provider's lists, from the workspace snapshot of `cwd` when the server has one.
---@param instance_id string|nil
---@param cwd string|nil
local function catalog(instance_id, cwd)
  local provider = require("t3code.settings").provider(instance_id)
  if not provider then
    return { slashCommands = {}, skills = {} }
  end
  for _, snapshot in ipairs(provider.workspaceSnapshots or {}) do
    if snapshot.cwd == cwd then
      return snapshot
    end
  end
  return provider
end

---@param skill table
local function skill_invocable(skill)
  return skill.enabled ~= false and skill.userInvocable ~= false
end

local function trim(text)
  return (text:gsub("%s+", " "))
end

--- The text from the start of the word being typed to the cursor, and where that word starts.
---@param line string
---@param col integer byte offset of the cursor
local function token_before(line, col)
  local before = line:sub(1, col)
  local start = before:find("[^%s]*$")
  return before:sub(start), start - 1
end

local function edit(row, from, to, text)
  return { range = { start = { line = row, character = from }, ["end"] = { line = row, character = to } }, newText = text }
end

---@param context t3code.CompletionContext
---@return lsp.CompletionItem[]
local function slash_items(context, row, from, to, at_prompt_start)
  local items = {}
  if context.model then
    items[#items + 1] = {
      label = "model",
      kind = KIND.Keyword,
      detail = "Switch response model for this thread",
      textEdit = edit(row, from, to, ""),
      command = { title = "Choose the model", command = "t3code.model" },
      sortText = "0model",
    }
  end
  local cwd = context.cwd()
  local lists = catalog(context.instance_id(), cwd)
  local skills = vim.tbl_filter(skill_invocable, lists.skills or {})
  local skill_names = {}
  for _, skill in ipairs(skills) do
    skill_names[skill.name:lower()] = true
  end
  if at_prompt_start then
    for _, command in ipairs(lists.slashCommands or {}) do
      items[#items + 1] = {
        label = command.name,
        kind = KIND.Function,
        detail = command.description and trim(command.description) or (command.input and command.input.hint) or "provider command",
        textEdit = edit(row, from, to, "/" .. command.name .. " "),
        sortText = "1" .. command.name,
      }
    end
  end
  -- A skill that is also a provider command is already listed above.
  local listed = {}
  for _, item in ipairs(items) do
    listed[item.label:lower()] = true
  end
  for _, skill in ipairs(skills) do
    if not listed[skill.name:lower()] then
      items[#items + 1] = {
        label = "skill:" .. skill.name,
        filterText = skill.name,
        kind = KIND.Module,
        detail = trim(skill.shortDescription or skill.description or (skill.scope and (skill.scope .. " skill")) or "skill"),
        textEdit = edit(row, from, to, "$" .. skill.name .. " "),
        sortText = "2" .. skill.name,
      }
    end
  end
  return items
end

---@param context t3code.CompletionContext
local function skill_items(context, row, from, to)
  local items = {}
  for _, skill in ipairs(catalog(context.instance_id(), context.cwd()).skills or {}) do
    if skill_invocable(skill) then
      items[#items + 1] = {
        label = skill.displayName or skill.name,
        filterText = skill.name,
        kind = KIND.Module,
        detail = trim(skill.shortDescription or skill.description or (skill.scope and (skill.scope .. " skill")) or "skill"),
        textEdit = edit(row, from, to, "$" .. skill.name .. " "),
        sortText = skill.name,
      }
    end
  end
  return items
end

--- A file the way the desktop composer writes it: a markdown link, so the agent gets the path.
---@param path string
local function file_link(path)
  local label = vim.fs.basename(path:gsub("/$", "")):gsub("([%[%]\\])", "\\%1")
  local destination = path:gsub("[%s%(%)]", function(c)
    return ("%%%02X"):format(c:byte())
  end)
  return ("[%s](%s) "):format(label, destination)
end

local function path_items(context, query, row, from, to, done)
  local cwd = context.cwd()
  if not cwd then
    return done({})
  end
  require("t3code").request("projects.searchEntries", { cwd = cwd, query = query, limit = 40 }, function(err, result)
    if err then
      return done({})
    end
    local items = {}
    for i, entry in ipairs(result.entries or {}) do
      local directory = entry.kind == "directory"
      local name = vim.fs.basename(entry.path)
      items[#items + 1] = {
        label = name .. (directory and "/" or ""),
        filterText = entry.path,
        kind = directory and KIND.Folder or KIND.File,
        detail = vim.fs.dirname(entry.path) ~= "." and vim.fs.dirname(entry.path) or nil,
        textEdit = edit(row, from, to, file_link(entry.path)),
        sortText = ("%04d"):format(i), -- the server ranks them
      }
    end
    done(items)
  end)
end

---@param params lsp.CompletionParams
---@param respond fun(err: any, result: lsp.CompletionList)
local function complete(params, respond)
  local context, buf = context_for_uri(params.textDocument.uri)
  local function empty()
    respond(nil, { isIncomplete = false, items = {} })
  end
  if not context or not vim.api.nvim_buf_is_valid(buf) then
    return empty()
  end
  local row, col = params.position.line, params.position.character
  local line = vim.api.nvim_buf_get_lines(buf, row, row + 1, false)[1] or ""
  local token, from = token_before(line, col)
  local sigil = token:sub(1, 1)
  local query = token:sub(2)
  if sigil == "/" then
    -- A second slash makes it a path, not a command.
    if query:find("/", 1, true) then
      return empty()
    end
    return respond(nil, { isIncomplete = false, items = slash_items(context, row, from, col, row == 0 and from == 0) })
  elseif sigil == "$" then
    return respond(nil, { isIncomplete = false, items = skill_items(context, row, from, col) })
  elseif sigil == "@" then
    return path_items(context, query, row, from, col, function(items)
      respond(nil, { isIncomplete = true, items = items })
    end)
  end
  empty()
end

local function server(dispatchers)
  local closing = false
  local id = 0
  local handlers = {
    initialize = function(_, respond)
      respond(nil, {
        capabilities = {
          positionEncoding = "utf-8",
          completionProvider = { triggerCharacters = { "/", "@", "$" }, resolveProvider = false },
          executeCommandProvider = { commands = { "t3code.model" } },
        },
        serverInfo = { name = "t3code" },
      })
    end,
    shutdown = function(_, respond)
      respond(nil, vim.NIL)
    end,
    ["textDocument/completion"] = complete,
    ["workspace/executeCommand"] = function(params, respond)
      if params.command == "t3code.model" then
        local context = contexts[vim.api.nvim_get_current_buf()]
        if context and context.model then
          vim.schedule(context.model)
        end
      end
      respond(nil, vim.NIL)
    end,
  }
  return {
    request = function(method, params, callback)
      id = id + 1
      local handler = handlers[method]
      if handler then
        vim.schedule(function()
          handler(params, callback)
        end)
      else
        callback(nil, vim.NIL)
      end
      return true, id
    end,
    notify = function(method)
      if method == "exit" then
        dispatchers.on_exit(0, 0)
      end
      return true
    end,
    is_closing = function()
      return closing
    end,
    terminate = function()
      closing = true
    end,
  }
end

local path_quieted = false

--- blink.cmp's `path` source answers a lone `/` with the filesystem root, drowning the commands.
--- It stays off in composer buffers and untouched everywhere else.
local function quiet_blink_path()
  if path_quieted then
    return
  end
  local ok, config = pcall(require, "blink.cmp.config")
  local provider = ok and config.sources and config.sources.providers and config.sources.providers.path
  if not provider then
    return
  end
  path_quieted = true
  local previous = provider.enabled
  provider.enabled = function()
    if vim.b.t3code_compose then
      return false
    end
    if type(previous) == "function" then
      return previous()
    end
    return previous ~= false
  end
end

--- Serves completions in a composer buffer.
---@param buf integer
---@param context t3code.CompletionContext
function M.attach(buf, context)
  contexts[buf] = context
  vim.b[buf].t3code_compose = true
  quiet_blink_path()
  vim.api.nvim_create_autocmd("BufWipeout", {
    buffer = buf,
    once = true,
    callback = function()
      contexts[buf] = nil
    end,
  })
  -- The provider lists load once; later completions read the cache.
  require("t3code.settings").load(function() end)
  vim.lsp.start({
    name = "t3code",
    cmd = server,
    root_dir = vim.fn.getcwd(),
  }, {
    bufnr = buf,
    reuse_client = function(client)
      return client.name == "t3code"
    end,
    silent = true,
  })
end

return M
