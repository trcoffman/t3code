-- Finds the local T3 Code server and a bearer token for it. Everything here reads: the one thing
-- that writes is the token cache under Neovim's own state directory.
local ws = require("t3code.ws")

local M = {}

---@param cfg t3code.Config
function M.home(cfg)
  return cfg.home or vim.env.T3CODE_HOME or vim.fs.joinpath(vim.uv.os_homedir(), ".t3")
end

---@param cfg t3code.Config
---@return { host: string, port: integer }|nil, string|nil
function M.server(cfg)
  local origin = cfg.origin or vim.env.T3CODE_ORIGIN
  if not origin then
    local path = vim.fs.joinpath(M.home(cfg), "userdata", "server-runtime.json")
    local file = io.open(path, "r")
    if not file then
      return nil, ("no running T3 Code server found (%s is missing); start T3 Code or set `origin`"):format(path)
    end
    local ok, state = pcall(vim.json.decode, file:read("*a"), { luanil = { object = true, array = true } })
    file:close()
    if not ok or type(state) ~= "table" or not state.origin then
      return nil, path .. " is not valid server runtime state"
    end
    if state.pid and not pcall(vim.uv.kill, state.pid, 0) then
      return nil, "the T3 Code server that wrote " .. path .. " is no longer running"
    end
    origin = state.origin
  end
  local host, port = origin:match("^https?://%[?([^%]/:]+)%]?:(%d+)")
  if not host then
    return nil, "cannot read a host and port from origin " .. origin
  end
  if not ws.is_loopback(host) then
    return nil, ("%s is not a loopback address; this plugin only talks to T3 Code on this machine"):format(host)
  end
  return { host = host, port = tonumber(port) }
end

local function cache_path(cfg)
  local dir = vim.fs.joinpath(vim.fn.stdpath("state"), "t3code")
  vim.fn.mkdir(dir, "p", "0o700")
  return vim.fs.joinpath(dir, "token-" .. vim.fn.sha256(M.home(cfg)):sub(1, 12))
end

local function token_cmd(cfg)
  if cfg.token_cmd then
    return cfg.token_cmd
  end
  local cmd = { "t3", "auth", "session", "issue", "--token-only", "--label", "neovim" }
  if cfg.home or vim.env.T3CODE_HOME then
    vim.list_extend(cmd, { "--base-dir", M.home(cfg) })
  end
  return cmd
end

--- Calls `cb` with a token: configured, from the environment, cached, or freshly issued.
--- `fresh` skips the cache after the server rejected it.
---@param cfg t3code.Config
---@param cb fun(token: string|nil, err: string|nil)
---@param fresh boolean
function M.token(cfg, cb, fresh)
  local explicit = cfg.token or vim.env.T3CODE_TOKEN
  if explicit and explicit ~= "" then
    return cb(explicit)
  end
  local path = cache_path(cfg)
  if not fresh then
    local file = io.open(path, "r")
    if file then
      local cached = vim.trim(file:read("*a"))
      file:close()
      if cached ~= "" then
        return cb(cached)
      end
    end
  end
  local cmd = token_cmd(cfg)
  local ok, err = pcall(vim.system, cmd, { text = true }, function(result)
    vim.schedule(function()
      local token = vim.trim(result.stdout or "")
      if result.code ~= 0 or token == "" then
        return cb(nil, ("`%s` failed: %s"):format(table.concat(cmd, " "), vim.trim(result.stderr or "")))
      end
      local fd = vim.uv.fs_open(path, "w", tonumber("600", 8))
      if fd then
        vim.uv.fs_write(fd, token)
        vim.uv.fs_close(fd)
      end
      cb(token)
    end)
  end)
  if not ok then
    cb(nil, ("cannot run `%s`: %s"):format(table.concat(cmd, " "), err))
  end
end

return M
