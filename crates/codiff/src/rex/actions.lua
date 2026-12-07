-- codiff runs these actions with "rex do SCRIPT --action": to find an agent's terminal
-- and paste into it.

local TERM = "com.superlogical.terminal"
local AGENTS = {
  codex = "Codex",
  claude = "Claude Code",
  opencode = "OpenCode",
  pi = "Pi",
  agy = "Antigravity",
}

-- A failed Rex call returns nil and an error message.
local function must(res, err)
  if err ~= nil then error(err, 0) end
  return res
end

local function agent_in(id)
  local ok, p = pcall(function()
    return must(rex.block.call(TERM, "process", { block_id = id }))
  end)
  if not ok then return nil end
  local front = p.foreground or {}
  local name = (front.argv0 or ""):match("([^/]+)$") or ""
  return AGENTS[name], front.cwd
end

rex.action{
  name = "codiff_agents",
  title = "codiff: agents",
  args = { from = "string?", root = "string", own = "string" },
  run = function(ctx, args)
    if args.from ~= nil then
      local agent = agent_in(args.from)
      if agent ~= nil then return { { block = args.from, agent = agent } } end
    end
    local found = {}
    for _, b in ipairs(must(rex.session.list_blocks{}).blocks or {}) do
      -- The block codiff was opened from has no agent by now.
      if b.creator_name == TERM and b.block_id ~= args.own and b.block_id ~= args.from then
        local agent, cwd = agent_in(b.block_id)
        local inside = cwd ~= nil
          and (cwd == args.root or cwd:sub(1, #args.root + 1) == args.root .. "/")
        if agent ~= nil and inside then
          table.insert(found, { block = b.block_id, agent = agent })
        end
      end
    end
    return found
  end,
}

-- Pastes the text into the block, for the reviewer to send. A program that doesn't
-- take pastes would send each line as it came, so it gets nothing.
rex.action{
  name = "codiff_send",
  title = "codiff: send",
  args = { block = "string", text = "string" },
  run = function(ctx, args)
    local pastes = false
    for _, mode in ipairs(must(rex.block.call(TERM, "modes", { block_id = args.block })).modes or {}) do
      if mode.name == "bracketed_paste" then pastes = mode.set end
    end
    if not pastes then error("it doesn't take a paste", 0) end
    must(rex.block.call(TERM, "write", {
      block_id = args.block,
      data = "\27[200~" .. args.text .. "\27[201~",
    }))
    return {}
  end,
}
