-- The picker integration with a real snacks.nvim on the runtimepath (T3_TEST_SNACKS=<path>).
vim.opt.rtp:prepend(vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":h:h"))
vim.opt.rtp:prepend(vim.env.T3_TEST_SNACKS)
dofile(vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":h:h") .. "/plugin/t3code.lua")
require("snacks").setup({ picker = { enabled = true } })
local t3 = require("t3code")
local store = require("t3code.store")
t3.setup({ origin = vim.env.T3_TEST_ORIGIN, token = vim.env.T3_TEST_TOKEN, picker = "snacks" })

local failed = false
local function check(ok, msg) print((ok and "ok   " or "FAIL ") .. msg) failed = failed or not ok end

assert(t3.client())
vim.wait(15000, function() return store.synced end, 50)

-- Static picker: threads.
vim.cmd("T3Threads")
local picker
vim.wait(300, function() return false end, 50) -- let snacks finish creating the picker
vim.wait(5000, function() picker = Snacks.picker.get()[1]; return picker ~= nil and #picker:items() > 0 end, 50)
check(picker ~= nil and #picker:items() >= 1, "T3Threads opens a snacks picker with items: " .. (picker and #picker:items() or 0))
local item = picker and picker:items()[1]
check(item and item.preview and item.preview.text:find("#", 1, true) ~= nil, "items carry a markdown preview")
if picker then picker:close() end

-- Live picker: server-side search.
vim.cmd("T3Search hello")
vim.wait(300, function() return false end, 50)
vim.wait(8000, function() picker = Snacks.picker.get()[1]; return picker ~= nil and #picker:items() > 0 end, 50)
check(picker ~= nil and #picker:items() > 0, "T3Search finds the thread by message text: " .. (picker and #picker:items() or 0) .. " matches")
if picker and picker:items()[1] then print("      first: " .. picker:items()[1].text) end
if picker then picker:close() end

vim.cmd(failed and "cq!" or "qa!")
