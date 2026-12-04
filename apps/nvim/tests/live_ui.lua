-- Live end-to-end check against a dev server with a jj project registered:
--   T3_TEST_ORIGIN=http://127.0.0.1:PORT T3_TEST_TOKEN=... T3_TEST_PROJECT=/path/to/jj/repo \
--     nvim --headless -u NONE -l tests/live_ui.lua
-- Uses the free devReplay provider, so no real agent turn runs.
vim.opt.rtp:prepend(vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":h:h"))
dofile(vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":h:h") .. "/plugin/t3code.lua")
local t3 = require("t3code")
local store = require("t3code.store")
t3.setup({ origin = vim.env.T3_TEST_ORIGIN, token = vim.env.T3_TEST_TOKEN, workspace = "root" })

local failed = false
local function check(ok, msg)
  print((ok and "ok   " or "FAIL ") .. msg)
  failed = failed or not ok
end
local function wait(fn, ms)
  return vim.wait(ms or 15000, fn, 50)
end

assert(t3.client())
check(wait(function() return store.synced end), "shell synchronized")

local project
for _, p in pairs(store.projects) do
  if p.workspaceRoot == vim.env.T3_TEST_PROJECT then project = p end
end
check(project ~= nil, "test project is in the shell stream")

-- Sidebar shows the project.
vim.cmd("T3Sidebar")
wait(function() return table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), "\n"):find("jjproj", 1, true) end, 3000)
local sidebar = table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), "\n")
check(sidebar:find("jjproj", 1, true) ~= nil, "sidebar lists the project\n" .. sidebar)
vim.cmd("wincmd l")

-- Workspace choices come from the server (git refs of a colocated jj repo).
local refs
t3.request("vcs.listRefs", { cwd = project.workspaceRoot, refKind = "local", limit = 100 }, function(err, v) refs = err or v end)
wait(function() return refs ~= nil end)
check(refs and refs.isRepo == true, "vcs.listRefs sees the jj repo as a repository")

-- Start a thread through the same call the UI makes.
local launched
project.defaultModelSelection = { instanceId = "devReplay", model = "showcase" }
t3.launch(project, "say hello from neovim", function(id) launched = id end)
check(wait(function() return launched ~= nil end), "launchThread returned a thread id")
check(wait(function() return store.threads[launched] ~= nil end), "new thread reached the sidebar store")

-- Open it and wait for the reply to stream in.
t3.open(launched)
local function transcript()
  return table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), "\n")
end
check(wait(function() return transcript():find("## Assistant", 1, true) ~= nil end), "transcript shows the assistant's reply")
local text = transcript()
check(text:find("say hello from neovim", 1, true) ~= nil, "transcript shows my message")
-- A follow-up message goes through dispatchCommand and gets its own reply.
check(wait(function() local t = store.threads[launched] return t and t.status ~= "running" and t.status ~= "starting" and t.status ~= "preparing" end, 90000), "first run settled") -- the showcase script is a long run
local send_err, sent = "pending", false
t3.send(launched, "second message from neovim", function(err) send_err, sent = err, true end)
check(wait(function() return sent end) and send_err == nil, "follow-up send is accepted: " .. vim.inspect(send_err))
check(wait(function() return transcript():find("second message from neovim", 1, true) ~= nil end), "follow-up appears in the transcript")
check(wait(function() local _, n = transcript():gsub("## Assistant", "") return n >= 2 end), "follow-up gets a second reply")
print("---- transcript ----\n" .. text:sub(1, 900) .. "\n--------------------")

-- jj: set a revset, read it back through the shell stream, and resolve it for diffview.
require("t3code.jj").set_revset(launched, "main..feat")
check(wait(function()
  local t = store.threads[launched]
  return t and t.vcsScope and t.vcsScope.revset == "main..feat"
end), "thread revset round-trips through the server")
local range, err = require("t3code.jj").range(project.workspaceRoot, "main..feat")
check(range ~= nil and #range.base == 40 and #range.head == 40, "jj revset resolves to git commits: " .. vim.inspect(range or err))
local git = vim.system({ "git", "-C", project.workspaceRoot, "diff", "--stat", range.base .. ".." .. range.head }, { text = true }):wait()
check(git.stdout:find("b.txt", 1, true) ~= nil, "git sees the stack's change between those ids")
local bad = select(2, require("t3code.jj").range(project.workspaceRoot, "nonexistent_bookmark"))
check(bad ~= nil, "a bad revset reports jj's error")

require("t3code.jj").set_revset(launched, nil)
check(wait(function() local t = store.threads[launched] return t and not t.vcsScope end), "clearing the revset works")

vim.cmd(failed and "cq!" or "qa!")
