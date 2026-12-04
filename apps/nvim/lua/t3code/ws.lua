-- Minimal RFC 6455 client over vim.uv. Plain ws:// to a loopback address only: this build of
-- T3 Code never accepts anything else, so there is no TLS and no permessage-deflate.
local uv = vim.uv
local bit = require("bit")

local M = {}

local OP_CONT, OP_TEXT, OP_CLOSE, OP_PING, OP_PONG = 0x0, 0x1, 0x8, 0x9, 0xA

---@param host string
function M.is_loopback(host)
  return host == "localhost" or host == "::1" or host:match("^127%.%d+%.%d+%.%d+$") ~= nil
end

local function mask_payload(payload, mask)
  local out, n = {}, #payload
  local m1, m2, m3, m4 = mask:byte(1, 4)
  local key = { m1, m2, m3, m4 }
  local chunk = {}
  for i = 1, n do
    chunk[#chunk + 1] = string.char(bit.bxor(payload:byte(i), key[((i - 1) % 4) + 1]))
    if #chunk == 4096 then
      out[#out + 1] = table.concat(chunk)
      chunk = {}
    end
  end
  out[#out + 1] = table.concat(chunk)
  return table.concat(out)
end

---@param opcode integer
---@param payload string
function M.encode_frame(opcode, payload)
  local len = #payload
  local header = string.char(0x80 + opcode)
  if len < 126 then
    header = header .. string.char(0x80 + len)
  elseif len < 65536 then
    header = header .. string.char(0x80 + 126, bit.rshift(len, 8), bit.band(len, 0xff))
  else
    header = header
      .. string.char(0x80 + 127, 0, 0, 0, 0)
      .. string.char(
        bit.band(bit.rshift(len, 24), 0xff),
        bit.band(bit.rshift(len, 16), 0xff),
        bit.band(bit.rshift(len, 8), 0xff),
        bit.band(len, 0xff)
      )
  end
  local mask = uv.random(4)
  return header .. mask .. mask_payload(payload, mask)
end

--- Reads one frame from the front of `buf`.
---@return { fin: boolean, opcode: integer, payload: string }|nil frame, string rest
function M.decode_frame(buf)
  if #buf < 2 then
    return nil, buf
  end
  local b1, b2 = buf:byte(1, 2)
  local len = bit.band(b2, 0x7f)
  local pos = 3
  if len == 126 then
    if #buf < 4 then
      return nil, buf
    end
    local a, b = buf:byte(3, 4)
    len, pos = a * 256 + b, 5
  elseif len == 127 then
    if #buf < 10 then
      return nil, buf
    end
    local a, b, c, d = buf:byte(7, 10)
    len, pos = ((a * 256 + b) * 256 + c) * 256 + d, 11
  end
  local masked = bit.band(b2, 0x80) ~= 0
  local mask
  if masked then
    if #buf < pos + 3 then
      return nil, buf
    end
    mask, pos = buf:sub(pos, pos + 3), pos + 4
  end
  if #buf < pos + len - 1 then
    return nil, buf
  end
  local payload = buf:sub(pos, pos + len - 1)
  if mask then
    payload = mask_payload(payload, mask)
  end
  return { fin = bit.band(b1, 0x80) ~= 0, opcode = bit.band(b1, 0x0f), payload = payload }, buf:sub(pos + len)
end

---@class t3code.WsHandlers
---@field on_open fun()
---@field on_message fun(text: string)
---@field on_close fun(reason: string|nil)

---@class t3code.Ws
---@field send fun(self: t3code.Ws, text: string)
---@field close fun(self: t3code.Ws)

--- Connects and upgrades. Handlers run on the libuv thread; callers `vim.schedule` before
--- touching the editor.
---@param opts { host: string, port: integer, path: string, headers: table<string,string>? }
---@param handlers t3code.WsHandlers
---@return t3code.Ws
function M.connect(opts, handlers)
  assert(M.is_loopback(opts.host), "t3code only connects to loopback addresses")
  local tcp = assert(uv.new_tcp())
  local ws = { open = false, closed = false }
  local buf, fragments, fragment_opcode = "", {}, nil
  local upgraded = false

  local function finish(reason)
    if ws.closed then
      return
    end
    ws.closed = true
    ws.open = false
    if not tcp:is_closing() then
      tcp:read_stop()
      tcp:close()
    end
    handlers.on_close(reason)
  end

  local function write(data)
    if not ws.closed and not tcp:is_closing() then
      tcp:write(data)
    end
  end

  local function handle_frame(frame)
    if frame.opcode == OP_PING then
      write(M.encode_frame(OP_PONG, frame.payload))
    elseif frame.opcode == OP_CLOSE then
      write(M.encode_frame(OP_CLOSE, frame.payload:sub(1, 2)))
      finish("closed by server")
    elseif frame.opcode == OP_TEXT or frame.opcode == OP_CONT then
      if frame.opcode == OP_TEXT then
        fragments, fragment_opcode = {}, OP_TEXT
      end
      fragments[#fragments + 1] = frame.payload
      if frame.fin and fragment_opcode == OP_TEXT then
        local text = table.concat(fragments)
        fragments = {}
        handlers.on_message(text)
      end
    end
  end

  local function on_data(chunk)
    buf = buf .. chunk
    if not upgraded then
      local stop = buf:find("\r\n\r\n", 1, true)
      if not stop then
        return
      end
      local head = buf:sub(1, stop + 3)
      buf = buf:sub(stop + 4)
      local status = head:match("^HTTP/1%.1 (%d+)")
      if status ~= "101" then
        local body = buf:sub(1, 400)
        return finish(("upgrade refused (HTTP %s) %s"):format(status or "?", body))
      end
      upgraded, ws.open = true, true
      handlers.on_open()
    end
    while true do
      local frame, rest = M.decode_frame(buf)
      if not frame then
        break
      end
      buf = rest
      handle_frame(frame)
    end
  end

  local function start(address)
    tcp:connect(address, opts.port, function(err)
      if err then
        return finish(err)
      end
      local key = vim.base64.encode(uv.random(16))
      local lines = {
        ("GET %s HTTP/1.1"):format(opts.path),
        ("Host: %s:%d"):format(opts.host, opts.port),
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: " .. key,
        "Sec-WebSocket-Version: 13",
      }
      for name, value in pairs(opts.headers or {}) do
        lines[#lines + 1] = name .. ": " .. value
      end
      tcp:write(table.concat(lines, "\r\n") .. "\r\n\r\n")
      tcp:read_start(function(read_err, chunk)
        if read_err then
          return finish(read_err)
        end
        if not chunk then
          return finish("connection closed")
        end
        on_data(chunk)
      end)
    end)
  end

  if opts.host == "localhost" then
    uv.getaddrinfo("localhost", nil, { family = "inet", socktype = "stream" }, function(err, res)
      if err or not res or not res[1] then
        return finish(err or "could not resolve localhost")
      end
      start(res[1].addr)
    end)
  else
    start(opts.host)
  end

  function ws:send(text)
    write(M.encode_frame(OP_TEXT, text))
  end

  function ws:close()
    if ws.closed then
      return
    end
    write(M.encode_frame(OP_CLOSE, ""))
    finish("closed by client")
  end

  return ws
end

return M
