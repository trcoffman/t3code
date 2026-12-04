-- Jujutsu. A thread in a jj repository can carry a revset: the revisions that hold its work,
-- which T3 Code shows as one diff. The server is on this machine, so jj can resolve that revset
-- here, and in a colocated repository jj's commit ids are git's, which diffview reads as is.
local store = require("t3code.store")

local M = {}

local TEMPLATE = 'commit_id ++ "\\n"'

---@param cwd string
---@param revset string
---@return string[]|nil ids, string|nil err
local function commit_ids(cwd, revset)
  local ok, done = pcall(function()
    return vim.system({ "jj", "log", "-R", cwd, "--no-graph", "-r", revset, "-T", TEMPLATE }, { text = true }):wait(10000)
  end)
  if not ok then
    return nil, "cannot run jj: " .. tostring(done)
  end
  if done.code ~= 0 then
    return nil, vim.trim(done.stderr or "jj failed")
  end
  return vim.split(vim.trim(done.stdout or ""), "\n", { trimempty = true })
end

--- The commit before the revset's stack and the stack's head, which is what diffview compares.
---@param cwd string
---@param revset string
---@return { base: string, head: string }|nil, string|nil
function M.range(cwd, revset)
  -- Revsets are untrusted text in a jj argument, never a shell string; `-r` takes it whole.
  local heads, err = commit_ids(cwd, ("heads(%s)"):format(revset))
  if not heads then
    return nil, err
  end
  if #heads ~= 1 then
    return nil, ("the revset has %d heads; choose one connected stack"):format(#heads)
  end
  local bases
  bases, err = commit_ids(cwd, ("roots(%s)-"):format(revset))
  if not bases then
    return nil, err
  end
  if #bases ~= 1 then
    return nil, "the revset's stack does not sit on exactly one parent"
  end
  return { base = bases[1], head = heads[1] }
end

---@param thread table a thread shell
function M.cwd(thread)
  local project = store.projects[thread.projectId]
  return thread.worktreePath or (project and project.workspaceRoot)
end

--- Sets, or with nil clears, the thread's revset.
---@param thread_id string
---@param revset string|nil
function M.set_revset(thread_id, revset)
  revset = revset and vim.trim(revset) or nil
  if revset == "" then
    revset = nil
  end
  if revset and revset:sub(1, 1) == "-" then
    return vim.notify("t3code: a revset cannot start with a dash", vim.log.levels.ERROR)
  end
  require("t3code").dispatch({
    type = "thread.metadata.update",
    threadId = thread_id,
    -- vim.NIL encodes as JSON null, which clears the scope; absent would leave it alone.
    vcsScope = revset and { kind = "jj", revset = revset } or vim.NIL,
  }, function(err)
    if not err then
      vim.notify(revset and ("t3code: thread revset is now " .. revset) or "t3code: thread revset cleared")
    end
  end)
end

--- `jj log` of a revset, one line per change, for previews and the recent-changes list. Run in
--- the thread's checkout; the revset is one argument to `-r`, never part of a shell string.
---@param cwd string
---@param revset string
---@param limit integer|nil
---@return { id: string, description: string, age: string }[]|nil, string|nil
local function log(cwd, revset, limit)
  local ok, done = pcall(function()
    return vim.system({
      "jj", "log", "-R", cwd, "--no-graph", "--limit", tostring(limit or 20), "-r", revset, "-T",
      'change_id.shortest(8) ++ "\t" ++ description.first_line() ++ "\t" ++ committer.timestamp().ago() ++ "\n"',
    }, { text = true }):wait(10000)
  end)
  if not ok then
    return nil, "cannot run jj: " .. tostring(done)
  end
  if done.code ~= 0 then
    return nil, vim.trim(done.stderr or "jj failed")
  end
  local changes = {}
  for _, line in ipairs(vim.split(done.stdout or "", "\n", { trimempty = true })) do
    local id, description, age = unpack(vim.split(line, "\t", { plain = true }))
    changes[#changes + 1] = { id = id, description = description ~= "" and description or "(no description)", age = age or "" }
  end
  return changes
end

---@param cwd string
---@param revset string
---@return string markdown
local function preview(cwd, revset)
  local lines = { "# " .. revset, "" }
  local changes, err = log(cwd, revset, 15)
  if not changes then
    return table.concat(vim.list_extend(lines, { "_" .. err .. "_" }), "\n")
  end
  if #changes == 0 then
    lines[#lines + 1] = "_no changes_"
  end
  for _, change in ipairs(changes) do
    lines[#lines + 1] = ("- `%s` %s  _%s_"):format(change.id, change.description, change.age)
  end
  return table.concat(lines, "\n")
end

---@param thread_id string
local function pick_from_change(thread_id, cwd)
  local changes, err = log(cwd, "ancestors(@, 25) ~ root()", 25)
  if not changes then
    return vim.notify("t3code: " .. err, vim.log.levels.ERROR)
  end
  local items = {}
  for _, change in ipairs(changes) do
    items[#items + 1] = {
      label = ("%s  %s  %s"):format(change.id, change.description, change.age),
      value = change.id .. "::@",
      preview = preview(cwd, change.id .. "::@"),
    }
  end
  require("t3code.pickers").pick({
    title = "Revset from change … through @",
    items = items,
    on_select = function(revset)
      M.set_revset(thread_id, revset)
    end,
  })
end

--- Picks the revset of `thread_id`: ready-made ones with a preview of the changes each selects,
--- a stack starting at a recent change, your own text, or none.
---@param thread_id string
---@param revset string|nil given on the command line: set it without asking
function M.choose_revset(thread_id, revset)
  if revset and revset ~= "" then
    return M.set_revset(thread_id, revset)
  end
  local thread = store.threads[thread_id]
  local cwd = thread and M.cwd(thread)
  if not cwd then
    return
  end
  local current = thread.vcsScope and thread.vcsScope.revset
  local items = {}
  local function add(label, value, rev)
    items[#items + 1] = { label = label, value = value, preview = rev and preview(cwd, rev) or nil }
  end
  if current then
    add("Current  " .. current, { keep = true }, current)
  end
  for _, candidate in ipairs({
    { "@", "Working copy change" },
    { "trunk()..@", "Everything since trunk" },
    { "mine() & ~::trunk()", "My changes not yet on trunk" },
  }) do
    if candidate[1] ~= current then
      add(("%-24s %s"):format(candidate[1], candidate[2]), { revset = candidate[1] }, candidate[1])
    end
  end
  add("From a recent change…", { recent = true })
  add("Type a revset…", { custom = true })
  if current then
    add("Clear the revset", { clear = true })
  end
  require("t3code.pickers").pick({
    title = "Thread revset",
    items = items,
    on_select = function(choice)
      if choice.revset then
        M.set_revset(thread_id, choice.revset)
      elseif choice.recent then
        pick_from_change(thread_id, cwd)
      elseif choice.custom then
        vim.ui.input({ prompt = "Thread revset: ", default = current or "" }, function(input)
          if input and vim.trim(input) ~= "" then
            M.set_revset(thread_id, input)
          end
        end)
      elseif choice.clear then
        M.set_revset(thread_id, nil)
      end
    end,
  })
end

return M
