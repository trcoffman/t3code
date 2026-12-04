-- The T3 Code tab: the sidebar on the left and one content window beside it. The plugin owns every
-- window in this tab, so a thread never lands in some other split and no empty window is left over.
local M = {}

local tab ---@type integer|nil
local home_buf ---@type integer|nil

local function sidebar()
  return require("t3code.ui.sidebar")
end

function M.valid()
  return tab ~= nil and vim.api.nvim_tabpage_is_valid(tab)
end

--- Whether the current tab is the T3 Code tab.
function M.is_current()
  return M.valid() and vim.api.nvim_get_current_tabpage() == tab
end

local function sidebar_win()
  if not M.valid() then
    return nil
  end
  local buf = sidebar().buffer()
  for _, win in ipairs(vim.api.nvim_tabpage_list_wins(tab)) do
    if vim.api.nvim_win_get_buf(win) == buf then
      return win
    end
  end
end

local function context_win()
  if not M.valid() then
    return nil
  end
  local buf = require("t3code.ui.context").buffer()
  for _, win in ipairs(vim.api.nvim_tabpage_list_wins(tab)) do
    if vim.api.nvim_win_get_buf(win) == buf then
      return win
    end
  end
end

local function content_win()
  if not M.valid() then
    return nil
  end
  local side, context = sidebar_win(), context_win()
  for _, win in ipairs(vim.api.nvim_tabpage_list_wins(tab)) do
    if win ~= side and win ~= context and vim.api.nvim_win_get_config(win).relative == "" then
      return win
    end
  end
end

local wanted_cwd ---@type string|nil

--- The tab's directory follows the open thread's checkout, so a terminal opened from this tab
--- (a kitty tab with the same cwd, say) starts in that project. A tab-local directory moves only
--- when the tab is current, so a change made from elsewhere waits for the next visit.
local function apply_cwd()
  if wanted_cwd and M.is_current() and vim.fn.isdirectory(wanted_cwd) == 1 and vim.fn.getcwd(-1, 0) ~= wanted_cwd then
    vim.cmd("tcd " .. vim.fn.fnameescape(wanted_cwd))
  end
end

---@param dir string|nil
function M.set_cwd(dir)
  wanted_cwd = dir or wanted_cwd
  apply_cwd()
end

vim.api.nvim_create_autocmd("TabEnter", { group = vim.api.nvim_create_augroup("t3code.layout.cwd", {}), callback = apply_cwd })

local context_hidden = false ---@type boolean set by `toggle_context`; the panel stays away until asked back

--- The thread panel at the right edge, when there is room for it beside a thread.
local function ensure_context()
  local want = require("t3code").config.context ~= false and not context_hidden and vim.o.columns >= 120
  local win = context_win()
  if win and not want then
    pcall(vim.api.nvim_win_close, win, true)
  elseif want and not win then
    local content = assert(content_win())
    vim.api.nvim_set_current_win(content)
    vim.cmd(("botright vertical %dsplit"):format(require("t3code.ui.context").WIDTH))
    require("t3code.ui.context").attach(vim.api.nvim_get_current_win())
    vim.api.nvim_set_current_win(content)
  end
end

--- What the content window shows before a thread is chosen.
local function home()
  if home_buf and vim.api.nvim_buf_is_valid(home_buf) then
    return home_buf
  end
  home_buf = vim.api.nvim_create_buf(false, true)
  vim.bo[home_buf].buftype = "nofile"
  vim.bo[home_buf].bufhidden = "hide"
  vim.bo[home_buf].swapfile = false
  vim.api.nvim_buf_set_lines(home_buf, 0, -1, false, {
    "",
    "  <CR> or l open · h close · n new thread · w new thread, choose where it runs",
    "  / search · q close this tab",
  })
  vim.bo[home_buf].modifiable = false
  return home_buf
end

--- The content window shows only plugin buffers, so it drops the editing chrome. A window split
--- off the sidebar also inherits its fixed buffer and width, which this undoes.
local function style_content(win)
  for opt, value in pairs({
    winfixbuf = false,
    winfixwidth = false,
    number = false,
    relativenumber = false,
    signcolumn = "no",
    foldcolumn = "0",
    cursorline = false,
    list = false,
    spell = false,
    winbar = "%{%v:lua.require('t3code.ui.thread').winbar()%}",
  }) do
    vim.wo[win][opt] = value
  end
end

local function ensure_content()
  local win = content_win()
  if win then
    return win
  end
  local context = context_win()
  if context then
    vim.api.nvim_set_current_win(context)
    vim.cmd("leftabove vertical split")
  else
    vim.api.nvim_set_current_win(assert(sidebar_win()))
    vim.cmd("botright vertical split")
  end
  win = vim.api.nvim_get_current_win()
  style_content(win)
  vim.api.nvim_win_set_buf(win, home())
  style_content(win)
  vim.api.nvim_win_set_width(assert(sidebar_win()), sidebar().WIDTH)
  if context then
    vim.api.nvim_win_set_width(context, require("t3code.ui.context").WIDTH)
  end
  return win
end

--- Shows the T3 Code tab, creating it on first use, and leaves the sidebar focused.
function M.open()
  if M.valid() then
    vim.api.nvim_set_current_tabpage(tab)
  else
    vim.cmd("tabnew")
    tab = vim.api.nvim_get_current_tabpage()
    vim.api.nvim_win_set_buf(0, home())
    style_content(0)
  end
  if not sidebar_win() then
    vim.cmd(("topleft vertical %dsplit"):format(sidebar().WIDTH))
    sidebar().attach(vim.api.nvim_get_current_win())
  end
  ensure_content()
  ensure_context()
  vim.api.nvim_set_current_win(assert(sidebar_win()))
end

--- Shows or hides the thread panel on the right.
function M.toggle_context()
  if not M.valid() then
    return
  end
  context_hidden = context_win() ~= nil
  local current = vim.api.nvim_get_current_win()
  ensure_context()
  if vim.api.nvim_win_is_valid(current) then
    vim.api.nvim_set_current_win(current)
  end
end

--- Puts `buf` in the content window and focuses it. Returns the window and the buffer it replaced.
---@param buf integer
---@return integer win, integer previous
function M.show(buf)
  M.open()
  local win = assert(content_win())
  local previous = vim.api.nvim_win_get_buf(win)
  vim.api.nvim_win_set_buf(win, buf)
  -- Window options set locally belong to the buffer on show; a different buffer gets the globals.
  style_content(win)
  vim.api.nvim_set_current_win(win)
  return win, previous
end

function M.focus_context()
  local win = context_win()
  if win then
    vim.api.nvim_set_current_win(win)
  end
end

---@return boolean focused
function M.focus_sidebar()
  local win = sidebar_win()
  if not win then
    return false
  end
  vim.api.nvim_set_current_tabpage(tab)
  vim.api.nvim_set_current_win(win)
  return true
end

function M.close()
  if not M.valid() or #vim.api.nvim_list_tabpages() == 1 then
    return
  end
  if pcall(vim.cmd, ("tabclose %d"):format(vim.api.nvim_tabpage_get_number(tab))) then
    tab = nil
  end
end

function M.toggle()
  if M.is_current() then
    M.close()
  else
    sidebar().open()
  end
end

return M
