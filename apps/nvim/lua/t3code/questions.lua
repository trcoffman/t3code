-- Questions the agent asks mid-run (a `user_input` runtime request). Each one is answered in turn
-- from a picker of its options; a free-text answer goes through an input prompt. The answers go
-- back as one `runtime-request.respond`, shaped as the desktop sends them.
local store = require("t3code.store")

local M = {}

local OTHER = {}
local SKIP = {}
local DONE = {}

---@param thread_id string
---@return table|nil request the thread's pending `user_input` request summary
function M.pending(thread_id)
  local thread = store.threads[thread_id]
  local request = thread and thread.pendingRuntimeRequest
  return request and request.kind == "user_input" and request or nil
end

--- The question item the pending request belongs to.
---@param thread_id string
---@return table|nil
function M.item(thread_id)
  local request = M.pending(thread_id)
  if not request then
    return nil
  end
  for _, item in ipairs(require("t3code.ui.thread").items(thread_id)) do
    if item.type == "user_input_request" and item.requestId == request.id then
      return item
    end
  end
end

---@param option { label: string, value: string|nil }
local function value_of(option)
  return option.value or option.label
end

--- Asks one question; calls `done` with its answer, or nothing when the user backs out.
---@param question table
---@param done fun(answer: string|string[])
local function ask_one(question, done)
  local pickers = require("t3code.pickers")
  local title = question.header .. ": " .. question.question:gsub("%s+", " ")
  local custom_allowed = question.allowCustomAnswer ~= false
  local optional = question.required == false

  local function custom()
    vim.ui.input({ prompt = question.question .. "\n> ", default = question.initialAnswer }, function(text)
      if text ~= nil and (text ~= "" or optional) then
        done(question.multiSelect and { text } or text)
      end
    end)
  end

  if #question.options == 0 then
    return custom()
  end

  local function describe(option)
    return option.description ~= "" and ("%s  ·  %s"):format(option.label, option.description) or option.label
  end
  local function preview(option)
    return option.preview or option.description
  end

  if not question.multiSelect then
    local items = {}
    for _, option in ipairs(question.options) do
      items[#items + 1] = { label = describe(option), value = value_of(option), preview = preview(option) }
    end
    if custom_allowed then
      items[#items + 1] = { label = "Other…  ·  type your own answer", value = OTHER }
    end
    if optional then
      items[#items + 1] = { label = "Skip", value = SKIP }
    end
    return pickers.pick({
      title = title,
      items = items,
      on_select = function(value)
        if value == OTHER then
          custom()
        else
          done(value == SKIP and "" or value)
        end
      end,
    })
  end

  -- Several may be chosen: the list reopens with ticks until Done.
  local chosen = {}
  local function step()
    local items = {}
    for _, option in ipairs(question.options) do
      local value = value_of(option)
      items[#items + 1] = {
        label = ("%s %s"):format(vim.tbl_contains(chosen, value) and "[x]" or "[ ]", describe(option)),
        value = value,
        preview = preview(option),
      }
    end
    if custom_allowed then
      items[#items + 1] = { label = "Other…  ·  type your own answer", value = OTHER }
    end
    items[#items + 1] = { label = ("Done  (%d chosen)"):format(#chosen), value = DONE }
    pickers.pick({
      title = title .. "  (choose any, then Done)",
      items = items,
      on_select = function(value)
        if value == DONE then
          if #chosen > 0 or optional then
            return done(chosen)
          end
          vim.notify("t3code: choose at least one answer", vim.log.levels.INFO)
        elseif value == OTHER then
          return custom()
        else
          local at = vim.fn.index(chosen, value)
          if at >= 0 then
            table.remove(chosen, at + 1)
          else
            chosen[#chosen + 1] = value
          end
        end
        step()
      end,
    })
  end
  step()
end

--- Walks every question of the thread's pending request, then sends the answers.
---@param thread_id string
function M.answer(thread_id)
  local request = M.pending(thread_id)
  if not request then
    return vim.notify("t3code: no question is waiting in this thread", vim.log.levels.INFO)
  end
  local item = M.item(thread_id)
  if not item then
    return vim.notify("t3code: the question has not loaded yet", vim.log.levels.INFO)
  end
  local answers = {}
  local function step(i)
    local question = item.questions[i]
    if not question then
      return require("t3code").answer(thread_id, request.id, answers)
    end
    ask_one(question, function(answer)
      answers[question.id] = answer
      step(i + 1)
    end)
  end
  step(1)
end

return M
