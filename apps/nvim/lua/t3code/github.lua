-- GitHub is octo.nvim's job. This only finds the pull requests a thread is linked to and hands
-- one to octo; with octo missing it opens the URL in the browser.
local store = require("t3code.store")

local M = {}

---@param thread table
---@return table[] links { repository, number, url }
local function links(thread)
  local out, seen = {}, {}
  for _, link in ipairs(thread.pullRequests or {}) do
    if not seen[link.url] then
      seen[link.url] = true
      out[#out + 1] = link
    end
  end
  local legacy = thread.linkedPullRequest
  if legacy and not seen[legacy.url] then
    out[#out + 1] = legacy
  end
  return out
end

--- Opens the pull request in a tab of its own, in the thread's checkout so octo's checkout and review
--- commands run against the right repository.
local function open(link, thread)
  local ok, uri = pcall(function()
    return require("octo.uri").get_pull_request_uri(link.number, link.repository)
  end)
  if ok then
    vim.cmd.tabedit(vim.fn.fnameescape(uri))
    local project = thread and store.projects[thread.projectId]
    local dir = thread and (thread.worktreePath or (project and project.workspaceRoot))
    if dir and vim.fn.isdirectory(dir) == 1 then
      vim.cmd("tcd " .. vim.fn.fnameescape(dir))
    end
    return
  end
  vim.notify("t3code: octo.nvim not available; opening in the browser", vim.log.levels.INFO)
  vim.ui.open(link.url)
end

---@param thread_id string
function M.open_pr(thread_id)
  local thread = store.threads[thread_id]
  local found = thread and links(thread) or {}
  if #found == 0 then
    return vim.notify("t3code: this thread has no linked pull request", vim.log.levels.INFO)
  end
  if #found == 1 then
    return open(found[1], thread)
  end
  local items = {}
  for _, link in ipairs(found) do
    items[#items + 1] = { label = ("%s#%d"):format(link.repository, link.number), value = link }
  end
  require("t3code.pickers").pick({ title = "Pull requests", items = items, on_select = function(link) open(link, thread) end })
end

return M
