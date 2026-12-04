-- Effect RPC (JSON, one message per WebSocket text frame) as T3 Code's server speaks it.
-- Requests are { _tag = "Request", id, tag, payload, headers }. Unary calls answer with one
-- Exit; streams answer with Chunks, each of which must be Acked or the server stops sending,
-- then an Exit when they end.
local ws = require("t3code.ws")

local M = {}

local PING_MS = 20000
local ORCHESTRATION_PROTOCOL = 2
local decode_opts = { luanil = { object = true, array = true } }

---@class t3code.RpcError
---@field message string
---@field tag string|nil
---@field raw any

---@param exit table
---@return t3code.RpcError
local function failure(exit)
  for _, cause in ipairs(exit.cause or {}) do
    if cause._tag == "Fail" then
      local err = cause.error
      if type(err) == "table" then
        return { message = err.message or err._tag or "request failed", tag = err._tag, raw = err }
      end
      return { message = tostring(err), raw = err }
    elseif cause._tag == "Die" then
      return { message = "server defect: " .. vim.inspect(cause.defect), tag = "Die", raw = cause.defect }
    end
  end
  return { message = "request interrupted", tag = "Interrupt" }
end

---@class t3code.RpcClient
---@field status "idle"|"connecting"|"connected"|"unauthorized"|"disconnected"
local Client = {}
Client.__index = Client

---@param opts { host: string, port: integer, token: fun(cb: fun(token: string|nil, err: string|nil), fresh: boolean), on_status: fun(status: string, detail: string|nil)? }
function M.new(opts)
  return setmetatable({
    opts = opts,
    status = "idle",
    next_id = 0,
    pending = {},
    outbox = {},
    backoff = 1000,
    refresh_token = false,
  }, Client)
end

function Client:_set_status(status, detail)
  self.status = status
  if self.opts.on_status then
    self.opts.on_status(status, detail)
  end
end

function Client:_raw_send(message)
  if self.ws and self.ws.open then
    self.ws:send(vim.json.encode(message))
    return true
  end
  return false
end

function Client:_stop_ping()
  if self.ping then
    self.ping:stop()
    self.ping:close()
    self.ping = nil
  end
end

function Client:_dispatch_request(id, entry)
  self:_raw_send({
    _tag = "Request",
    id = id,
    tag = entry.tag,
    payload = type(entry.payload) == "function" and entry.payload() or entry.payload,
    headers = {},
  })
end

function Client:_on_open()
  self.backoff = 1000
  self:_set_status("connected")
  self:_stop_ping()
  self.ping = assert(vim.uv.new_timer())
  self.ping:start(PING_MS, PING_MS, function()
    self:_raw_send({ _tag = "Ping" })
  end)
  -- Streams survive a reconnect: tell their owners to drop state, then subscribe afresh.
  local streams = {}
  for _, entry in pairs(self.pending) do
    if entry.kind == "stream" then
      streams[#streams + 1] = entry
    end
  end
  self.pending = {}
  for _, entry in ipairs(streams) do
    if entry.handlers.once then
      -- A command (push, commit) that streams progress must never run twice.
      if entry.handlers.on_end then
        entry.handlers.on_end({ message = "connection lost; check the result before retrying" })
      end
    else
      if entry.handlers.on_reset then
        entry.handlers.on_reset()
      end
      self:_track(entry)
    end
  end
  local outbox = self.outbox
  self.outbox = {}
  for _, entry in ipairs(outbox) do
    self:_track(entry)
  end
end

function Client:_track(entry)
  self.next_id = self.next_id + 1
  local id = tostring(self.next_id)
  entry.id = id
  self.pending[id] = entry
  self:_dispatch_request(id, entry)
end

function Client:_on_close(reason)
  self:_stop_ping()
  self.ws = nil
  local unauthorized = reason and reason:find("HTTP 401", 1, true) ~= nil
  -- Unary calls cannot be replayed safely; streams are re-sent by _on_open.
  for id, entry in pairs(self.pending) do
    if entry.kind == "unary" then
      self.pending[id] = nil
      entry.cb({ message = "connection lost: " .. (reason or "closed") })
    end
  end
  if self.stopped then
    return self:_set_status("idle")
  end
  self:_set_status("disconnected", reason)
  if unauthorized then
    -- A cached token may have been revoked: mint a new one once before giving up.
    self.refresh_token = true
    if not self.retried_auth then
      self.retried_auth = true
      return self:connect()
    end
    return self:_set_status("unauthorized", reason)
  end
  local delay = self.backoff
  self.backoff = math.min(self.backoff * 2, 15000)
  vim.defer_fn(function()
    if not self.stopped and not self.ws and self.status == "disconnected" then
      self:connect()
    end
  end, delay)
end

---@param message table
function Client:_on_message(message)
  local tag = message._tag
  if tag == "Chunk" then
    local entry = self.pending[tostring(message.requestId)]
    if entry and entry.kind == "stream" then
      for _, value in ipairs(message.values or {}) do
        local ok, err = pcall(entry.handlers.on_item, value)
        if not ok then
          vim.notify("t3code: " .. tostring(err), vim.log.levels.ERROR)
        end
      end
      self:_raw_send({ _tag = "Ack", requestId = message.requestId })
    end
  elseif tag == "Exit" then
    local id = tostring(message.requestId)
    local entry = self.pending[id]
    if not entry then
      return
    end
    self.pending[id] = nil
    if entry.kind == "unary" then
      if message.exit._tag == "Success" then
        entry.cb(nil, message.exit.value)
      else
        entry.cb(failure(message.exit))
      end
    elseif entry.handlers.on_end then
      entry.handlers.on_end(message.exit._tag == "Failure" and failure(message.exit) or nil)
    end
  elseif tag == "ClientProtocolError" or tag == "Defect" then
    vim.notify("t3code: protocol error " .. vim.inspect(message.error or message.defect), vim.log.levels.WARN)
  end
end

function Client:connect()
  if self.ws or self.status == "connecting" then
    return
  end
  self.stopped = false
  self:_set_status("connecting")
  self.opts.token(function(token, err)
    if not token then
      return self:_set_status("unauthorized", err or "no token")
    end
    self.ws = ws.connect({
      host = self.opts.host,
      port = self.opts.port,
      path = ("/ws?orchestrationProtocol=%d"):format(ORCHESTRATION_PROTOCOL),
      headers = { Authorization = "Bearer " .. token },
    }, {
      on_open = vim.schedule_wrap(function()
        self.retried_auth = false
        self:_on_open()
      end),
      on_message = vim.schedule_wrap(function(text)
        local ok, decoded = pcall(vim.json.decode, text, decode_opts)
        if not ok then
          return
        end
        -- A frame carries one message, or an array of them.
        local messages = decoded._tag and { decoded } or decoded
        for _, message in ipairs(messages) do
          self:_on_message(message)
        end
      end),
      on_close = vim.schedule_wrap(function(reason)
        self:_on_close(reason)
      end),
    })
  end, self.refresh_token)
  self.refresh_token = false
end

function Client:stop()
  self.stopped = true
  self.pending, self.outbox = {}, {}
  if self.ws then
    self.ws:close()
  end
end

---@param tag string
---@param payload table|fun(): table
---@param cb fun(err: t3code.RpcError|nil, value: any)
function Client:request(tag, payload, cb)
  local entry = { kind = "unary", tag = tag, payload = payload, cb = vim.schedule_wrap(cb) }
  self:_submit(entry)
end

---@class t3code.StreamHandlers
---@field on_item fun(item: table)
---@field on_end fun(err: t3code.RpcError|nil)?
---@field on_reset fun()?

--- Subscribes to a stream RPC. `payload` may be a function so a re-subscription can resume
--- from the owner's latest cursor. Returns a handle with `cancel()`.
---@param tag string
---@param payload table|fun(): table
---@param handlers t3code.StreamHandlers
function Client:stream(tag, payload, handlers)
  local wrapped = {
    on_item = handlers.on_item,
    on_end = handlers.on_end,
    on_reset = handlers.on_reset,
    once = handlers.once,
  }
  local entry = { kind = "stream", tag = tag, payload = payload, handlers = wrapped }
  self:_submit(entry)
  return {
    cancel = function()
      if entry.id then
        self:_raw_send({ _tag = "Interrupt", requestId = entry.id, interruptors = {} })
        self.pending[entry.id] = nil
      end
      for i, queued in ipairs(self.outbox) do
        if queued == entry then
          table.remove(self.outbox, i)
          break
        end
      end
      wrapped.on_item = function() end
      wrapped.on_end = nil
      wrapped.on_reset = nil
    end,
  }
end

function Client:_submit(entry)
  if self.status == "connected" then
    self:_track(entry)
  elseif self.status == "unauthorized" then
    if entry.kind == "unary" then
      entry.cb({ message = "not signed in to T3 Code (see :checkhealth t3code)", tag = "unauthorized" })
    end
  else
    self.outbox[#self.outbox + 1] = entry
    self:connect()
  end
end

return M
