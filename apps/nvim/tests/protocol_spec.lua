-- Headless checks for the parts that need no server: `nvim -l tests/protocol_spec.lua`
vim.opt.rtp:prepend(vim.fn.fnamemodify(debug.getinfo(1, "S").source:sub(2), ":h:h"))
local ws = require("t3code.ws")
local util = require("t3code.util")
local store = require("t3code.store")

local failures = 0
local function check(name, ok, detail)
  if not ok then
    failures = failures + 1
    print(("FAIL %s %s"):format(name, detail or ""))
  else
    print("ok   " .. name)
  end
end

-- Frames the client writes are masked; decoding them must give the payload back.
for _, size in ipairs({ 0, 5, 125, 126, 300, 65535, 65536, 70000 }) do
  local payload = string.rep("x", size)
  local frame, rest = ws.decode_frame(ws.encode_frame(1, payload))
  check("frame round trip " .. size, frame and frame.payload == payload and frame.opcode == 1 and rest == "")
end

-- A frame split across reads waits for the rest; two frames in one read come out one at a time.
local whole = ws.encode_frame(1, "hello") .. ws.encode_frame(1, "world")
local half = whole:sub(1, 4)
check("partial frame waits", ws.decode_frame(half) == nil)
local first, rest = ws.decode_frame(whole)
local second = ws.decode_frame(rest)
check("two frames in one read", first.payload == "hello" and second.payload == "world")

-- Unmasked server frames (what the server sends) decode too.
local server = string.char(0x81, 0x02) .. "hi"
check("server frame", ws.decode_frame(server).payload == "hi")

check("loopback only", ws.is_loopback("127.0.0.1") and ws.is_loopback("localhost") and not ws.is_loopback("192.168.1.2") and not ws.is_loopback("100.64.0.1"))
check("empty payload encodes as an object", vim.json.encode(vim.empty_dict()) == "{}")
check("uuid shape", util.uuid():match("^%x%x%x%x%x%x%x%x%-%x%x%x%x%-4%x%x%x%-[89ab]%x%x%x%-%x+$") ~= nil)

store.apply({ kind = "snapshot", snapshot = {
  snapshotSequence = 3,
  projects = { { id = "p1", title = "T3", workspaceRoot = "/work/t3" } },
  threads = { { id = "a", projectId = "p1", title = "A", updatedAt = "2026-01-01T00:00:00Z" }, { id = "b", projectId = "p1", title = "B", updatedAt = "2026-02-01T00:00:00Z" } },
  archivedThreads = { { id = "c", projectId = "p1", title = "C", updatedAt = "2026-03-01T00:00:00Z" } },
} })
check("store sorts newest first and hides archived", #store.list() == 2 and store.list()[1].id == "b")
store.apply({ kind = "thread.updated", sequence = 4, location = "archive", thread = { id = "b", projectId = "p1", title = "B", updatedAt = "x" } })
check("thread.updated moves to archive", #store.list() == 1 and #store.list({ archived = true }) == 2)
check("project for path", store.project_for_path("/work/t3/apps").id == "p1" and store.project_for_path("/work/t3x") == nil)
store.apply({ kind = "snapshot", resolvedRepositoryIdentityRoots = { "/work/t3" }, snapshot = {
  snapshotSequence = 3,
  projects = { { id = "p1", title = "T3 renamed", workspaceRoot = "/work/t3" } },
  threads = {},
  archivedThreads = {},
} })
check("enrichment snapshot merges projects and keeps threads", store.projects.p1.title == "T3 renamed" and #store.list() == 1 and #store.list({ archived = true }) == 2)

-- A picked setting shows at once and drops away when the shell reports it.
local t3 = require("t3code")
local thread_model = { instanceId = "claude", model = "haiku" }
store.apply({ kind = "thread.updated", sequence = 5, location = "active", thread = {
  id = "m", projectId = "p1", title = "M", updatedAt = "x", modelSelection = thread_model, runtimeMode = "approval-required",
} })
local chosen = { runtime_mode = "full-access" }
check("a chosen setting overlays the shell", t3.thread_settings("m", chosen).runtime_mode == "full-access" and chosen.runtime_mode ~= nil)
store.apply({ kind = "thread.updated", sequence = 6, location = "active", thread = {
  id = "m", projectId = "p1", title = "M", updatedAt = "x", modelSelection = thread_model, runtimeMode = "full-access",
} })
check("the overlay clears once the shell agrees", t3.thread_settings("m", chosen).runtime_mode == "full-access" and chosen.runtime_mode == nil)
check("interaction mode defaults to chat", t3.thread_settings("m").interaction_mode == "default")

local settings = require("t3code.settings")
check("summary uses the desktop labels", settings.summary({ model = thread_model, runtime_mode = "auto-accept-edits", interaction_mode = "plan" }) == "haiku · Auto-accept edits · Plan")
check("summary escapes % for a winbar", settings.summary({ model = { instanceId = "x", model = "100%" }, runtime_mode = "auto", interaction_mode = "default" }, true) == "100%% · Auto")

-- A file opened from T3 Code gets its own repository's root as the tab's directory.
local repo = vim.fn.tempname()
vim.fn.mkdir(repo .. "/.git", "p")
vim.fn.mkdir(repo .. "/src/deep", "p")
vim.fn.writefile({ "x" }, repo .. "/src/deep/f.lua")
check("repo root of a nested file", util.repo_root(repo .. "/src/deep/f.lua") == repo)
local start_tab = vim.api.nvim_get_current_tabpage()
util.open_file(repo .. "/src/deep/f.lua")
check("open_file sets the new tab's directory", vim.fn.getcwd(-1, 0) == vim.uv.fs_realpath(repo) and vim.api.nvim_get_current_tabpage() ~= start_tab)
vim.cmd("tabclose")
check("the tab it was opened from keeps its directory", vim.fn.getcwd(-1, 0) ~= vim.uv.fs_realpath(repo))

-- The sidebar places each thread in one section, in the desktop's precedence order.
local sidebar = require("t3code.ui.sidebar")
local now = 1780315200 -- 2026-06-01T12:00:00Z
local function iso(offset_seconds)
  return os.date("!%Y-%m-%dT%H:%M:%SZ", now + offset_seconds)
end
local function thread(id, fields)
  return vim.tbl_extend("force", { id = id, status = "idle", settledOverride = vim.NIL }, fields or {})
end
local placed = sidebar.sections({
  thread("snoozed", { snoozedUntil = iso(3600), pinnedAt = "2026-01-01T00:00:00Z" }),
  thread("woke", { snoozedUntil = iso(-60) }),
  thread("raised-hand", { snoozedUntil = iso(3600), pendingRuntimeRequest = { kind = "approval" } }),
  thread("settled", { settledOverride = "settled", activeRunId = "r" }),
  thread("pinned", { pinnedAt = "2026-01-01T00:00:00Z", activeRunId = "r" }),
  thread("working", { activeRunId = "r" }),
  thread("asking", { activeRunId = "r", pendingRuntimeRequest = { kind = "approval" } }),
  thread("idle"),
}, now)
local function ids(list)
  return table.concat(vim.tbl_map(function(t) return t.id end, list), ",")
end
check("snoozed wins over pinned", ids(placed.snoozed) == "snoozed")
check("settled and pinned hold running threads", ids(placed.settled) == "settled" and ids(placed.pinned) == "pinned")
check("working excludes threads waiting on you", ids(placed.working) == "working")
check("woke, raised-hand, asking and idle stay in the main list", ids(placed.active) == "woke,raised-hand,asking,idle")

vim.cmd(failures == 0 and "qa!" or "cq!")
