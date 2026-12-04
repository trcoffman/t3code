if vim.g.loaded_t3code or vim.fn.has("nvim-0.10") == 0 then
  return
end
vim.g.loaded_t3code = true

local function t3()
  return require("t3code")
end

local commands = {
  T3Sidebar = { fn = function() t3().sidebar() end, desc = "Toggle the T3 Code sidebar" },
  T3Revset = {
    fn = function(args)
      local id = require("t3code.ui.thread").current_thread_id()
      if not id then
        return vim.notify("t3code: open a thread first", vim.log.levels.INFO)
      end
      require("t3code.jj").choose_revset(id, args.args)
    end,
    nargs = "*",
    desc = "Pick the open thread's jj revset, or set the one given",
  },
  T3PR = {
    fn = function()
      local id = require("t3code.ui.thread").current_thread_id()
      if id then require("t3code.github").open_pr(id) end
    end,
    desc = "Open the thread's pull request in octo.nvim",
  },
  T3Commands = { fn = function() require("t3code.commands").open() end, desc = "Command palette for T3 Code" },
  T3Threads = { fn = function() t3().threads() end, desc = "Pick a T3 Code thread" },
  T3Archived = { fn = function() require("t3code.pickers").threads({ archived = true }) end, desc = "Pick an archived thread" },
  T3Search = {
    fn = function(args) t3().search(args.args ~= "" and args.args or nil) end,
    nargs = "*",
    desc = "Search every thread's messages",
  },
  T3New = { fn = function() t3().new_thread() end, desc = "Start a thread in a project" },
  T3Diff = { fn = function() t3().diff() end, desc = "Diff the open thread's changes in diffview" },
  T3Interrupt = {
    fn = function()
      local id = require("t3code.ui.thread").current_thread_id()
      if id then t3().interrupt(id) end
    end,
    desc = "Interrupt the open thread's run",
  },
  T3Send = {
    fn = function(args)
      local id = require("t3code.ui.thread").current_thread_id()
      if not id then
        return vim.notify("t3code: open a thread first", vim.log.levels.INFO)
      end
      if args.args ~= "" then
        return t3().send(id, args.args)
      end
      require("t3code.ui.thread").compose({ title = "Message", on_send = function(text, images) t3().with_attachments(images, function(a) t3().send(id, text, nil, a) end) end })
    end,
    nargs = "*",
    desc = "Send a message to the open thread",
  },
  T3Restart = { fn = function() t3().stop() end, desc = "Drop the connection; the next command reconnects" },
}

for name, spec in pairs(commands) do
  vim.api.nvim_create_user_command(name, spec.fn, { nargs = spec.nargs or 0, desc = spec.desc })
end
