-- Thread changes through diffview.nvim, with the choices the desktop Changes view offers: the
-- branch against its base, the uncommitted work, the thread's jj revset, the latest turn, any
-- turn, any commit, or everything the thread changed. Each turn's checkpoint is a git ref in the
-- thread's repository, and this plugin runs on the server's machine, so diffview reads it directly.
local jj = require("t3code.jj")
local store = require("t3code.store")
local util = require("t3code.util")

local M = {}

local base_override = {} ---@type table<string, string>  comparison base chosen per thread

local function scratch_diff(title, text)
  vim.cmd("tabnew")
  local buf = vim.api.nvim_get_current_buf()
  vim.bo[buf].buftype = "nofile"
  vim.bo[buf].bufhidden = "wipe"
  vim.bo[buf].swapfile = false
  vim.api.nvim_buf_set_name(buf, "t3code://diff/" .. title)
  vim.api.nvim_buf_set_lines(buf, 0, -1, false, util.lines(text ~= "" and text or "(no changes)"))
  vim.bo[buf].filetype = "diff"
  vim.bo[buf].modifiable = false
end

---@param cwd string
---@param args string
local function diffview(cwd, args)
  local before = vim.api.nvim_get_current_tabpage()
  vim.cmd(vim.trim(("DiffviewOpen -C=%s %s"):format(vim.fn.fnameescape(cwd), args)))
  -- Diffview opens a tab of its own; make it feel like working in that repository.
  if vim.api.nvim_get_current_tabpage() ~= before then
    vim.cmd("tcd " .. vim.fn.fnameescape(cwd))
  end
end

---@param projection table
local function index(projection)
  local scopes, by_id, ready = {}, {}, {}
  for _, scope in ipairs(projection.checkpointScopes or {}) do
    scopes[scope.id] = scope
  end
  for _, checkpoint in ipairs(projection.checkpoints or {}) do
    by_id[checkpoint.id] = checkpoint
    -- A scope's first checkpoint has no parent: it is the state before the run, not a turn.
    if checkpoint.status == "ready" and checkpoint.parentCheckpointId and scopes[checkpoint.scopeId] then
      ready[#ready + 1] = checkpoint
    end
  end
  table.sort(ready, function(a, b)
    return (a.capturedAt or "") > (b.capturedAt or "")
  end)
  return scopes, by_id, ready
end

--- A run's own changes: its checkpoint against the one before.
local function open_run(thread_id, scopes, by_id, checkpoint)
  local parent = checkpoint.parentCheckpointId and by_id[checkpoint.parentCheckpointId]
  if parent and parent.ref then
    return diffview(scopes[checkpoint.scopeId].cwd, ("%s..%s"):format(parent.ref, checkpoint.ref))
  end
  local run = checkpoint.appRunOrdinal
  if not run then
    return vim.notify("t3code: no earlier checkpoint to compare with", vim.log.levels.INFO)
  end
  require("t3code").request(
    "orchestration.getTurnDiff",
    { threadId = thread_id, fromTurnCount = run - 1, toTurnCount = run },
    function(err, result)
      if err then
        return vim.notify("t3code: " .. err.message, vim.log.levels.ERROR)
      end
      scratch_diff(("run-%d"):format(run), result.diff)
    end
  )
end

--- Everything the thread changed: the checkpoint taken before its first run against the working
--- tree, so the files stay editable on the right.
local function open_whole(projection)
  local scopes = {}
  for _, scope in ipairs(projection.checkpointScopes or {}) do
    scopes[scope.id] = scope
  end
  local base
  for _, checkpoint in ipairs(projection.checkpoints or {}) do
    local scope = scopes[checkpoint.scopeId]
    if checkpoint.status == "ready" and checkpoint.ref and not checkpoint.parentCheckpointId and scope then
      if not base or (scope.createdAt or "") < (scopes[base.scopeId].createdAt or "") then
        base = checkpoint
      end
    end
  end
  if not base then
    return vim.notify("t3code: this thread has no checkpoints yet", vim.log.levels.INFO)
  end
  diffview(scopes[base.scopeId].cwd, base.ref)
end

---@param thread table
---@param revset string
local function open_revset(thread, revset)
  local cwd = jj.cwd(thread)
  local range, err = jj.range(cwd, revset)
  if not range then
    return vim.notify("t3code: " .. err, vim.log.levels.ERROR)
  end
  diffview(cwd, ("%s..%s"):format(range.base, range.head))
end

--- Another ref to compare the branch against, remembered for this thread.
local function choose_base(thread_id, cwd, done)
  require("t3code").request("vcs.listRefs", { cwd = cwd, refKind = "all", limit = 100 }, function(err, result)
    if err then
      return vim.notify("t3code: " .. err.message, vim.log.levels.ERROR)
    end
    local items = {}
    for _, ref in ipairs(result.refs or {}) do
      items[#items + 1] = { label = ref.name, value = ref.name }
    end
    require("t3code.pickers").pick({
      title = "Compare against",
      items = items,
      on_select = function(name)
        base_override[thread_id] = name
        done()
      end,
    })
  end)
end

--- Commits on the thread's branch, newest first; one commit's own changes open.
local function pick_commit(cwd, base)
  require("t3code").request("review.getBranchCommits", { cwd = cwd, baseRef = base }, function(err, result)
    if err then
      return vim.notify("t3code: " .. err.message, vim.log.levels.ERROR)
    end
    local items = {}
    for _, commit in ipairs(result.commits or {}) do
      items[#items + 1] = {
        label = ("%s  %s  %s"):format(commit.sha:sub(1, 7), commit.subject, util.ago(commit.committedAt)),
        value = commit.sha,
      }
    end
    if #items == 0 then
      return vim.notify("t3code: no commits on this branch", vim.log.levels.INFO)
    end
    require("t3code.pickers").pick({
      title = "Commits" .. (result.truncated and " (latest)" or ""),
      items = items,
      on_select = function(sha)
        diffview(cwd, sha .. "^!")
      end,
    })
  end)
end

---@param thread_id string
---@param projection table
---@param status table|nil
local function pick_scope(thread_id, projection, status)
  local thread = store.threads[thread_id]
  local cwd = jj.cwd(thread)
  local scopes, by_id, ready = index(projection)
  local is_jj = status and status.vcs and status.vcs.kind == "jj"
  local revset = thread.vcsScope and thread.vcsScope.revset
  local base = base_override[thread_id] or (status and status.branchChanges and status.branchChanges.baseRef)
  local items = {}
  local function add(label, run, preview)
    items[#items + 1] = { label = label, value = run, preview = preview }
  end

  if base then
    local stats = status and status.branchChanges and status.branchChanges.baseRef == base and status.branchChanges
    add(
      ("Changes  vs %s%s"):format(base, stats and ("  +%d −%d"):format(stats.insertions, stats.deletions) or ""),
      function()
        diffview(cwd, base .. "...HEAD")
      end
    )
  end
  local tree = status and status.workingTree
  add(
    ("%s%s"):format(is_jj and "Working copy" or "Uncommitted", tree and ("  +%d −%d"):format(tree.insertions, tree.deletions) or ""),
    function()
      diffview(cwd, "")
    end
  )
  if revset then
    add("Revset  " .. revset, function()
      open_revset(thread, revset)
    end)
  end
  if ready[1] then
    add(("Latest turn  %s"):format(util.ago(ready[1].capturedAt)), function()
      open_run(thread_id, scopes, by_id, ready[1])
    end)
  end
  add("Everything this thread changed", function()
    open_whole(projection)
  end)
  for _, checkpoint in ipairs(ready) do
    local count = checkpoint.filesTotal and checkpoint.filesTotal.count or #checkpoint.files
    local lines = { ("# Turn %s"):format(checkpoint.appRunOrdinal or "?"), "" }
    for _, file in ipairs(checkpoint.files) do
      lines[#lines + 1] = ("- `%s` +%d −%d"):format(file.path, file.additions, file.deletions)
    end
    add(
      ("Turn %s  %d file%s  %s"):format(checkpoint.appRunOrdinal or "?", count, count == 1 and "" or "s", util.ago(checkpoint.capturedAt)),
      function()
        open_run(thread_id, scopes, by_id, checkpoint)
      end,
      table.concat(lines, "\n")
    )
  end
  add("Commits…", function()
    pick_commit(cwd, base)
  end)
  if base then
    add(("Compare against another ref…  (now %s)"):format(base), function()
      choose_base(thread_id, cwd, function()
        pick_scope(thread_id, projection, status)
      end)
    end)
  end
  if is_jj or revset then
    add(revset and "Edit revset…" or "Choose revset…", function()
      jj.choose_revset(thread_id)
    end)
  end

  require("t3code.pickers").pick({
    title = "T3 changes",
    items = items,
    on_select = function(run)
      run()
    end,
  })
end

--- Offers every view of the thread's changes, as the desktop Changes menu does.
---@param thread_id string|nil defaults to the thread in the current window
---@param opts { whole: boolean? }?  whole: skip the picker and open everything the thread changed
function M.open(thread_id, opts)
  if not pcall(require, "diffview") then
    return vim.notify("t3code: diffview.nvim is required for diffs", vim.log.levels.ERROR)
  end
  thread_id = thread_id or require("t3code.ui.thread").current_thread_id()
  local thread = thread_id and store.threads[thread_id]
  if not thread then
    return vim.notify("t3code: open a thread first", vim.log.levels.INFO)
  end
  local t3 = require("t3code")
  local function with_projection(fn)
    local cached = require("t3code.ui.thread").projection(thread_id)
    if cached then
      return fn(cached)
    end
    t3.request("orchestration.getThreadProjection", { threadId = thread_id }, function(err, projection)
      if err then
        return vim.notify("t3code: " .. err.message, vim.log.levels.ERROR)
      end
      fn(projection)
    end)
  end
  if opts and opts.whole then
    return with_projection(open_whole)
  end
  with_projection(function(projection)
    -- Branch, base, and totals come from the checkout; without them the picker still offers turns.
    t3.request("vcs.refreshStatus", { cwd = jj.cwd(thread), localOnly = true }, function(err, status)
      pick_scope(thread_id, projection, not err and status or nil)
    end)
  end)
end

--- File history over the thread's checkout, for tracing a change through earlier commits.
---@param thread_id string|nil
function M.history(thread_id)
  thread_id = thread_id or require("t3code.ui.thread").current_thread_id()
  local thread = thread_id and store.threads[thread_id]
  local cwd = thread and jj.cwd(thread)
  if not cwd then
    return vim.notify("t3code: open a thread first", vim.log.levels.INFO)
  end
  local before = vim.api.nvim_get_current_tabpage()
  vim.cmd(("DiffviewFileHistory -C=%s"):format(vim.fn.fnameescape(cwd)))
  if vim.api.nvim_get_current_tabpage() ~= before then
    vim.cmd("tcd " .. vim.fn.fnameescape(cwd))
  end
end

return M
