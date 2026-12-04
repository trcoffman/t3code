-- The shell view of the server: projects and thread summaries, kept current by one stream.
local M = {
  projects = {},
  threads = {},
  sequence = 0,
  synced = false,
  listeners = {},
}

local function emit()
  for _, fn in ipairs(M.listeners) do
    pcall(fn)
  end
end

function M.on_change(fn)
  M.listeners[#M.listeners + 1] = fn
end

function M.reset()
  M.projects, M.threads, M.sequence, M.synced = {}, {}, 0, false
  emit()
end

---@param item table an OrchestrationV2ShellStreamItem
function M.apply(item)
  local kind = item.kind
  if kind == "snapshot" then
    local snapshot = item.snapshot
    -- A snapshot naming resolved repository roots only refreshes those projects; its threads are
    -- empty by design, so it must merge instead of replacing the store.
    local partial = item.resolvedRepositoryIdentityRoots ~= nil
    if not partial then
      M.projects, M.threads = {}, {}
    end
    for _, project in ipairs(snapshot.projects or {}) do
      M.projects[project.id] = project
    end
    for _, thread in ipairs(snapshot.threads or {}) do
      M.threads[thread.id] = thread
    end
    for _, thread in ipairs(snapshot.archivedThreads or {}) do
      thread.archived = true
      M.threads[thread.id] = thread
    end
    M.sequence = partial and math.max(M.sequence, snapshot.snapshotSequence or 0) or snapshot.snapshotSequence or 0
  elseif kind == "synchronized" then
    M.synced = true
  elseif kind == "project.updated" then
    M.projects[item.project.id] = item.project
  elseif kind == "project.removed" then
    M.projects[item.projectId] = nil
  elseif kind == "thread.updated" then
    item.thread.archived = item.location == "archive" or nil
    M.threads[item.thread.id] = item.thread
  elseif kind == "thread.removed" then
    M.threads[item.threadId] = nil
  else
    return
  end
  if item.sequence then
    M.sequence = math.max(M.sequence, item.sequence)
  end
  emit()
end

---@param opts { archived: boolean?, project_id: string? }?
---@return table[] threads newest first
function M.list(opts)
  opts = opts or {}
  local out = {}
  for _, thread in pairs(M.threads) do
    if (thread.archived or false) == (opts.archived or false)
      and (not opts.project_id or thread.projectId == opts.project_id) then
      out[#out + 1] = thread
    end
  end
  table.sort(out, function(a, b)
    return (a.updatedAt or "") > (b.updatedAt or "")
  end)
  return out
end

---@param workspace_root string
function M.project_for_path(path)
  local best, best_len
  for _, project in pairs(M.projects) do
    local root = project.workspaceRoot
    if path == root or vim.startswith(path, root .. "/") then
      if not best or #root > best_len then
        best, best_len = project, #root
      end
    end
  end
  return best
end

return M
