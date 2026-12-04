-- The composer's completion server, called the way a completion plugin does:
--   nvim --headless -u NONE -l tests/completion_spec.lua
vim.opt.rtp:prepend(vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":h:h"))
local failures = 0
local function check(name, ok, detail)
  print((ok and "ok   " or "FAIL ") .. name .. (ok and "" or (" " .. (detail or ""))))
  if not ok then failures = failures + 1 end
end

local settings = require("t3code.settings")
settings.provider = function()
  return {
    slashCommands = { { name = "compact", description = "Compact" }, { name = "jujutsu", description = "VCS" } },
    skills = {
      { name = "jujutsu", enabled = true },
      { name = "deep-research", enabled = true, description = "Research" },
      { name = "hidden", enabled = true, userInvocable = false },
    },
  }
end
settings.load = function(cb) cb({}) end
require("t3code").request = function(tag, _, cb)
  assert(tag == "projects.searchEntries")
  cb(nil, { entries = { { path = "apps/nvim/lua/a b.lua", kind = "file" }, { path = "apps/nvim", kind = "directory" } } })
end

vim.cmd("enew")
vim.api.nvim_buf_set_name(0, "t3code://compose/x")
local buf = vim.api.nvim_get_current_buf()
require("t3code.lsp").attach(buf, { cwd = function() return "/x" end, instance_id = function() return "claude" end, model = function() end })
vim.wait(2000, function() return #vim.lsp.get_clients({ bufnr = buf, name = "t3code" }) > 0 end)

local function complete(text)
  vim.api.nvim_buf_set_lines(buf, 0, -1, false, { text })
  local params = { textDocument = { uri = vim.uri_from_bufnr(buf) }, position = { line = 0, character = #text } }
  local out = {}
  for _, response in pairs(vim.lsp.buf_request_sync(buf, "textDocument/completion", params, 3000) or {}) do
    for _, item in ipairs((response.result or {}).items or {}) do
      out[#out + 1] = item.label .. " => " .. (item.textEdit and item.textEdit.newText or "")
    end
  end
  return table.concat(out, "|")
end

check("/ offers /model, provider commands, and skills the commands lack", complete("/") == "model => |compact => /compact |jujutsu => /jujutsu |skill:deep-research => $deep-research ")
check("$ offers invocable skills as $name", complete("$") == "jujutsu => $jujutsu |deep-research => $deep-research ")
check("@ offers files as markdown links, directories too", complete("hi @ap") == "a b.lua => [a b.lua](apps/nvim/lua/a%20b.lua) |nvim/ => [nvim](apps/nvim) ")
check("a path is not a command", complete("/usr/b") == "")
check("provider commands only at the start of the prompt; skills anywhere", complete("hi /") == "model => |skill:jujutsu => $jujutsu |skill:deep-research => $deep-research ")

vim.cmd(failures == 0 and "qa!" or "cq!")
