-- Moving a thread between the sidebar's sections: settle, snooze, pin, archive. Each toggles, so
-- the same key undoes it.
local store = require("t3code.store")

local M = {}

---@param thread_id string
local function thread_of(thread_id)
  local thread = store.threads[thread_id]
  if not thread then
    vim.notify("t3code: no such thread", vim.log.levels.WARN)
  end
  return thread
end

---@param thread_id string
function M.settle(thread_id)
  local thread = thread_of(thread_id)
  if not thread then
    return
  end
  local t3 = require("t3code")
  if thread.settledOverride == "settled" then
    t3.dispatch({ type = "thread.unsettle", threadId = thread_id, reason = "user" })
  else
    t3.dispatch({ type = "thread.settle", threadId = thread_id })
  end
end

---@param thread_id string
function M.pin(thread_id)
  local thread = thread_of(thread_id)
  if not thread then
    return
  end
  require("t3code").dispatch({ type = thread.pinnedAt ~= nil and "thread.unpin" or "thread.pin", threadId = thread_id })
end

---@param thread_id string
function M.archive(thread_id)
  local thread = thread_of(thread_id)
  if not thread then
    return
  end
  require("t3code").dispatch({ type = thread.archived and "thread.unarchive" or "thread.archive", threadId = thread_id })
end

local function utc(epoch)
  return os.date("!%Y-%m-%dT%H:%M:%SZ", epoch)
end

--- The wake times offered, as epoch seconds, from `now`.
---@param now integer
---@return { label: string, at: integer }[]
function M.snooze_options(now)
  local t = os.date("*t", now)
  local function local_time(days_ahead, hour)
    return os.time({ year = t.year, month = t.month, day = t.day + days_ahead, hour = hour, min = 0, sec = 0 })
  end
  local options = {
    { label = "1 hour", at = now + 3600 },
    { label = "4 hours", at = now + 4 * 3600 },
  }
  if t.hour < 17 then
    options[#options + 1] = { label = "This evening (5pm)", at = local_time(0, 17) }
  end
  options[#options + 1] = { label = "Tomorrow morning (9am)", at = local_time(1, 9) }
  -- wday: Sunday is 1, so Monday is 2.
  local to_monday = (9 - t.wday) % 7
  options[#options + 1] = { label = "Next week (Monday 9am)", at = local_time(to_monday == 0 and 7 or to_monday, 9) }
  return options
end

--- Wakes a snoozed thread, or asks until when to snooze it.
---@param thread_id string
function M.snooze(thread_id)
  local thread = thread_of(thread_id)
  if not thread then
    return
  end
  local t3 = require("t3code")
  if require("t3code.ui.sidebar").section_of(thread, os.time()) == "snoozed" then
    return t3.dispatch({ type = "thread.unsnooze", threadId = thread_id, reason = "user" })
  end
  local items = {}
  for _, option in ipairs(M.snooze_options(os.time())) do
    items[#items + 1] = { label = ("%s  ·  %s"):format(option.label, os.date("%a %H:%M", option.at)), value = option.at }
  end
  require("t3code.pickers").pick({
    title = "Snooze until",
    items = items,
    on_select = function(at)
      t3.dispatch({ type = "thread.snooze", threadId = thread_id, snoozedUntil = utc(at) })
    end,
  })
end

--- Binds `gs` settle, `gz` snooze, `gk` keep (pin), `gx` archive on a buffer.
---@param buf integer
---@param thread_at fun(): string|nil the thread the keys act on
function M.map(buf, thread_at)
  local function map(lhs, fn, desc)
    vim.keymap.set("n", lhs, function()
      local id = thread_at()
      if id then
        fn(id)
      end
    end, { buffer = buf, nowait = true, desc = "T3: " .. desc })
  end
  map("gs", M.settle, "settle or unsettle the thread")
  map("gz", M.snooze, "snooze the thread, or wake it")
  map("gk", M.pin, "pin or unpin the thread")
  map("gx", M.archive, "archive or unarchive the thread")
end

return M
