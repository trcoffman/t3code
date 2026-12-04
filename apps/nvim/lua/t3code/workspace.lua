-- Where a new thread runs: the project's own checkout, a worktree that already exists, or a new
-- one. In a jj repository the server makes the new one a jj workspace, so there is nothing
-- jj-specific to ask for here beyond the wording.
local M = {}

---@param root string
function M.is_jj(root)
  return vim.uv.fs_stat(vim.fs.joinpath(root, ".jj")) ~= nil
end

---@param project table
---@param cb fun(strategy: table)
---@param opts { ask: boolean? }?
function M.choose(project, cb, opts)
  local mode = opts and opts.ask and "ask" or require("t3code").config.workspace
  if mode == "project" then
    mode = project.defaultThreadEnvMode == "worktree" and "worktree" or "root"
  end
  local root_strategy = { type = "root" }
  if mode == "root" then
    return cb(root_strategy)
  end

  require("t3code").request("vcs.listRefs", { cwd = project.workspaceRoot, refKind = "local", limit = 100 }, function(err, result)
    -- Not a repository, or the server cannot read it: the checkout is the only place to run.
    if err or not result.isRepo then
      return cb(root_strategy)
    end
    local jj = M.is_jj(project.workspaceRoot)
    local default_ref, items = nil, {
      { label = "This checkout  (" .. project.workspaceRoot .. ")", value = root_strategy },
    }
    for _, ref in ipairs(result.refs) do
      if ref.isDefault or (not default_ref and ref.current) then
        default_ref = ref
      end
      if ref.worktreePath and ref.worktreePath ~= project.workspaceRoot then
        items[#items + 1] = {
          label = ("Existing %s  %s  (%s)"):format(jj and "workspace" or "worktree", ref.name, ref.worktreePath),
          value = { type = "existing_worktree", worktreePath = ref.worktreePath, branch = ref.name },
        }
      end
    end
    if default_ref then
      table.insert(items, 2, {
        label = ("New %s from %s"):format(jj and "jj workspace" or "git worktree", default_ref.name),
        value = { type = "worktree", baseRef = default_ref.name },
      })
    end
    if mode == "worktree" and default_ref then
      return cb(items[2].value)
    end
    if #items == 1 then
      return cb(root_strategy)
    end
    require("t3code.pickers").pick({ title = "Run the thread in", items = items, on_select = cb })
  end)
end

return M
