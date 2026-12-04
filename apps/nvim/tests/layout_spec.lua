-- The T3 Code tab owns its windows. No server needed: the client is stubbed.
--   nvim --headless -u NONE -l tests/layout_spec.lua
vim.opt.rtp:prepend(vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":h:h"))
dofile(vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":h:h") .. "/plugin/t3code.lua")

local failures = 0
local function check(ok, msg) print((ok and "ok   " or "FAIL ") .. msg) if not ok then failures = failures + 1 end end

local t3 = require("t3code")
t3.client = function() return { status = "connected", stream = function() return { cancel = function() end } end } end

t3.request = function(_, _, cb) cb({ message = "stubbed" }) end

local function names()
  local out = {}
  for _, w in ipairs(vim.api.nvim_tabpage_list_wins(0)) do out[#out + 1] = vim.api.nvim_buf_get_name(vim.api.nvim_win_get_buf(w)) end
  table.sort(out)
  return out
end

vim.cmd("edit scratch.txt")
vim.cmd("T3Sidebar")
check(#vim.api.nvim_list_tabpages() == 2, "T3Sidebar opens its own tab")
check(#vim.api.nvim_tabpage_list_wins(0) == 2, "the tab holds only the sidebar and one content window")
check(vim.bo.filetype == "t3code-sidebar" and vim.wo.winfixbuf, "the sidebar is focused and its buffer is fixed")

local store = require("t3code.store")
local dir_a = vim.uv.fs_realpath(vim.fn.getcwd())
local dir_b = vim.uv.fs_realpath(vim.fn.fnamemodify(vim.fn.tempname(), ":h"))
store.projects.p1 = { id = "p1", title = "one", workspaceRoot = dir_a }
store.projects.p2 = { id = "p2", title = "two", workspaceRoot = dir_b }
store.threads.A = { id = "A", projectId = "p1", title = "A", status = "idle" }
store.threads.B = { id = "B", projectId = "p2", title = "B", status = "idle" }

t3.open("A")
check(vim.fn.getcwd(-1, 0) == dir_a, "the tab's directory is the open thread's project")
local a = vim.api.nvim_get_current_buf()
check(vim.api.nvim_buf_get_name(a):find("[A]", 1, true) ~= nil and #vim.api.nvim_tabpage_list_wins(0) == 2, "a thread opens in the content window")

t3.open("B")
check(not vim.api.nvim_buf_is_valid(a), "opening another thread wipes the previous one")
check(vim.fn.getcwd(-1, 0) == dir_b, "switching threads switches the tab's directory")
check(#vim.api.nvim_tabpage_list_wins(0) == 2, "still two windows")

vim.cmd("close")
check(#vim.api.nvim_tabpage_list_wins(0) == 1, "closing the content window leaves the sidebar")
t3.open("C")
check(#vim.api.nvim_tabpage_list_wins(0) == 2 and vim.api.nvim_buf_get_name(0):find("[C]", 1, true) ~= nil, "the content window comes back for the next thread")
check(vim.api.nvim_win_get_width(vim.api.nvim_tabpage_list_wins(0)[1]) == require("t3code.ui.sidebar").WIDTH, "the sidebar keeps its width")

vim.cmd("normal q")
check(vim.bo.filetype == "t3code-sidebar", "q in a thread returns to the sidebar")

vim.cmd("1tabnext")
t3.open("C")
check(vim.api.nvim_get_current_tabpage() == vim.api.nvim_list_tabpages()[2], "opening a thread from another tab switches to the T3 tab")

vim.cmd("T3Sidebar")
check(#vim.api.nvim_list_tabpages() == 1, "T3Sidebar inside the T3 tab closes it")
vim.cmd("T3Sidebar")
check(#vim.api.nvim_list_tabpages() == 2, "and opens it again")

vim.cmd(failures == 0 and "qa!" or "cq!")
