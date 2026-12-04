-- Live check against a dev server: T3_TEST_ORIGIN=http://127.0.0.1:PORT T3_TEST_TOKEN=... nvim -l tests/live_smoke.lua
vim.opt.rtp:prepend(vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":h:h"))
local t3 = require("t3code")
local store = require("t3code.store")
t3.setup({ origin = vim.env.T3_TEST_ORIGIN, token = vim.env.T3_TEST_TOKEN })

local done = false
local function finish(ok, msg)
  print((ok and "ok   " or "FAIL ") .. msg)
  if not ok then vim.g.failed = true end
end

local client = assert(t3.client())
vim.wait(10000, function() return store.synced end, 50)
finish(store.synced, ("shell synchronized: %d projects, %d threads"):format(vim.tbl_count(store.projects), vim.tbl_count(store.threads)))
finish(client.status == "connected", "status " .. client.status)

local result
t3.request("orchestration.searchThreads", { query = "test", limit = 5 }, function(err, value) result = { err = err, value = value } end)
vim.wait(10000, function() return result ~= nil end, 50)
finish(result and not result.err, "searchThreads answered " .. (result and result.err and result.err.message or ("with " .. #(result.value.matches or {}) .. " matches")))

local bad
t3.request("orchestration.getThreadProjection", { threadId = "does-not-exist" }, function(err) bad = err end)
vim.wait(10000, function() return bad ~= nil end, 50)
finish(bad and bad.message ~= nil, "failures decode: " .. (bad and bad.message or "none"))

vim.cmd(vim.g.failed and "cq!" or "qa!")
