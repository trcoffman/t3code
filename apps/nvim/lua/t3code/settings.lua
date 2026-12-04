-- What the desktop composer's footer chooses: the model, how much the agent may do on its own, and
-- Chat or Plan. The model catalog comes from the server; the labels match the desktop app.
local M = {}

local CATALOG_TTL_MS = 5 * 60 * 1000

---@type { id: string, label: string, description: string }[]
M.RUNTIME_MODES = {
  { id = "approval-required", label = "Supervised", description = "Ask before commands and file changes." },
  { id = "auto-accept-edits", label = "Auto-accept edits", description = "Auto-approve edits, ask before other actions." },
  { id = "auto", label = "Auto", description = "Supported providers approve routine actions; others still ask." },
  { id = "full-access", label = "Full access", description = "Allow commands and edits without prompts." },
}

local catalog ---@type table[]|nil
local fetched_at = 0
local waiting ---@type fun(providers: table[]|nil, err: table|nil)[]|nil

--- Providers with their models, fetched once and refreshed after a few minutes.
---@param cb fun(providers: table[]|nil, err: table|nil)
function M.load(cb)
  if catalog and vim.uv.now() - fetched_at < CATALOG_TTL_MS then
    return cb(catalog)
  end
  if waiting then
    waiting[#waiting + 1] = cb
    return
  end
  waiting = { cb }
  require("t3code").request("server.getConfig", vim.empty_dict(), function(err, config)
    local callbacks = waiting
    waiting = nil
    if not err then
      catalog, fetched_at = config.providers or {}, vim.uv.now()
    end
    for _, fn in ipairs(callbacks) do
      fn(catalog, err)
    end
  end)
end

function M.reset()
  catalog, fetched_at, waiting = nil, 0, nil
end

---@param instance_id string|nil
function M.provider(instance_id)
  for _, provider in ipairs(catalog or {}) do
    if provider.instanceId == instance_id then
      return provider
    end
  end
end

--- The model's display name, or its slug before the catalog arrives.
---@param selection table|nil
function M.model_label(selection)
  if not selection then
    return "no model"
  end
  local provider = M.provider(selection.instanceId)
  for _, model in ipairs(provider and provider.models or {}) do
    if model.slug == selection.model then
      return model.name
    end
  end
  return selection.model
end

---@param id string|nil
function M.runtime_label(id)
  for _, mode in ipairs(M.RUNTIME_MODES) do
    if mode.id == id then
      return mode.label
    end
  end
  return id or "?"
end

--- The modes the selected provider supports (all of them when it reports none).
---@param selection table|nil
function M.runtime_modes_for(selection)
  local provider = selection and M.provider(selection.instanceId)
  local supported = provider and provider.supportedRuntimeModes
  if not supported or #supported == 0 then
    return M.RUNTIME_MODES
  end
  return vim.tbl_filter(function(mode)
    return vim.tbl_contains(supported, mode.id)
  end, M.RUNTIME_MODES)
end

---@param current table|nil the selection in use, marked in the list
---@param cb fun(selection: table)
function M.pick_model(current, cb)
  M.load(function(providers, err)
    if err then
      return vim.notify("t3code: cannot read the model list: " .. err.message, vim.log.levels.ERROR)
    end
    local items = {}
    for _, provider in ipairs(providers or {}) do
      if provider.enabled and provider.installed and #provider.models > 0 then
        for _, model in ipairs(provider.models) do
          local selected = current and current.instanceId == provider.instanceId and current.model == model.slug
          if selected or not model.isLegacy then
            items[#items + 1] = {
              label = ("%s %s  ·  %s"):format(selected and "●" or " ", model.name, provider.displayName or provider.instanceId),
              value = { instanceId = provider.instanceId, model = model.slug },
            }
          end
        end
      end
    end
    if #items == 0 then
      return vim.notify("t3code: no providers are ready on the server", vim.log.levels.WARN)
    end
    require("t3code.pickers").pick({ title = "Model", items = items, on_select = cb })
  end)
end

---@param current string|nil
---@param selection table|nil the model in use, which decides the modes offered
---@param cb fun(mode: string)
function M.pick_runtime_mode(current, selection, cb)
  M.load(function()
    local items = {}
    for _, mode in ipairs(M.runtime_modes_for(selection)) do
      items[#items + 1] = {
        label = ("%s %s  ·  %s"):format(mode.id == current and "●" or " ", mode.label, mode.description),
        value = mode.id,
      }
    end
    require("t3code.pickers").pick({ title = "Access", items = items, on_select = cb })
  end)
end

---@class t3code.Settings
---@field model table|nil          { instanceId, model }
---@field runtime_mode string
---@field interaction_mode "default"|"plan"

--- "Haiku 4.5 · Supervised · Plan", the composer footer of the desktop app in one line.
---@param s t3code.Settings
---@param escape boolean|nil double `%` for a statusline
function M.summary(s, escape)
  local parts = { M.model_label(s.model), M.runtime_label(s.runtime_mode) }
  if s.interaction_mode == "plan" then
    parts[#parts + 1] = "Plan"
  end
  local text = table.concat(parts, " · ")
  return escape and text:gsub("%%", "%%%%") or text
end

--- Binds the three pickers on `buf`: `<prefix>m` model, `<prefix>M` access, `<prefix>P` plan or chat.
---@param buf integer
---@param prefix string
---@param get fun(): t3code.Settings
---@param set fun(field: "model"|"runtime_mode"|"interaction_mode", value: any)
function M.map_controls(buf, prefix, get, set)
  local function map(lhs, fn, desc)
    vim.keymap.set("n", prefix .. lhs, fn, { buffer = buf, nowait = prefix == "", desc = "T3: " .. desc })
  end
  map("m", function()
    M.pick_model(get().model, function(selection)
      set("model", selection)
    end)
  end, "choose the model")
  map("M", function()
    local current = get()
    M.pick_runtime_mode(current.runtime_mode, current.model, function(mode)
      set("runtime_mode", mode)
    end)
  end, "choose how much the agent may do unasked")
  map("P", function()
    set("interaction_mode", get().interaction_mode == "plan" and "default" or "plan")
  end, "toggle plan mode")
end

return M
