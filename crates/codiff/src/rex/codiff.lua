-- "codiff setup rex" wrote this file. To remove it, run "codiff setup rex --remove".
--
-- These are your settings of Codiff in Rex. To change one, uncomment and edit it,
-- then run "rex config reload". Codiff doesn't change this file. The action is in
-- codiff_open.lua, which "codiff setup rex" writes anew each time.
local settings = {
  -- key = "shift+cmd+r",    -- the key that opens and closes Codiff, or false for none
  -- placement = "split",    -- split, zoomed, overlay, or tab
  -- direction = "right",    -- of a split: right or down
  -- args = { "--agent", "pi" }, -- arguments Codiff always starts with
  -- agent = "pi",           -- an agent to start beside the review when only a shell runs
}

-- codiff_open.lua has the action. If it fails to load, the rest of Rex's
-- configuration still loads, and the key says why.
local ok, err = pcall(function() require("codiff_open")(settings) end)
if not ok then
  rex.action{ name = "codiff_toggle", title = "Toggle Codiff",
    run = function() error("codiff: " .. tostring(err), 0) end }
  local key = type(settings) == "table" and settings.key
  if key == nil then key = "shift+cmd+r" end
  if key then rex.bind(key, "codiff_toggle") end
end
