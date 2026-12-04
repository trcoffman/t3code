local M = {}

--- A random UUID v4, which is what the server's id fields accept.
function M.uuid()
  local bytes = { vim.uv.random(16):byte(1, 16) }
  bytes[7] = bit.bor(bit.band(bytes[7], 0x0f), 0x40)
  bytes[9] = bit.bor(bit.band(bytes[9], 0x3f), 0x80)
  local hex = {}
  for i, b in ipairs(bytes) do
    hex[i] = ("%02x"):format(b)
  end
  local h = table.concat(hex)
  return ("%s-%s-%s-%s-%s"):format(h:sub(1, 8), h:sub(9, 12), h:sub(13, 16), h:sub(17, 20), h:sub(21))
end

--- "3m", "2h", "5d" since an ISO timestamp.
---@param iso string|nil
function M.ago(iso)
  if not iso then
    return ""
  end
  local y, mo, d, h, mi, s = iso:match("^(%d+)-(%d+)-(%d+)T(%d+):(%d+):(%d+)")
  if not y then
    return ""
  end
  local then_ = os.time({ year = y, month = mo, day = d, hour = h, min = mi, sec = s })
  -- os.time reads the fields as local time; the stamp is UTC.
  local offset = os.time(os.date("*t", then_)) - os.time(os.date("!*t", then_))
  local secs = os.time() - (then_ + offset)
  if secs < 60 then
    return "now"
  elseif secs < 3600 then
    return ("%dm"):format(secs / 60)
  elseif secs < 86400 then
    return ("%dh"):format(secs / 3600)
  end
  return ("%dd"):format(secs / 86400)
end

---@param tbl table|nil
---@return string[]
function M.lines(text)
  return vim.split(text or "", "\n", { plain = true })
end

--- The repository or workspace root containing `path`, or its own directory when there is none.
---@param path string
function M.repo_root(path)
  local dir = vim.fn.isdirectory(path) == 1 and path or vim.fs.dirname(path)
  return vim.fs.root(dir, { ".jj", ".git" }) or dir
end

--- Opens a file in a new tab whose directory is the root of the repository it belongs to. T3 Code
--- works across repositories, so a file from another one should get that repository's pickers,
--- LSP root, and `:terminal`, not those of the directory nvim was started in.
---@param path string
---@param opts { line: integer? }?
function M.open_file(path, opts)
  path = vim.fn.fnamemodify(path, ":p")
  local root = M.repo_root(path)
  vim.cmd("tabnew")
  -- Before the file loads, so its LSP and project detection see the right directory from the start.
  vim.cmd("tcd " .. vim.fn.fnameescape(root))
  vim.cmd("edit " .. vim.fn.fnameescape(path))
  if opts and opts.line then
    pcall(vim.api.nvim_win_set_cursor, 0, { opts.line, 0 })
  end
end

return M
