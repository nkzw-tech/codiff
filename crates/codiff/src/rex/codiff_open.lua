-- "codiff setup rex" writes this code under the line that sets BIN, the path of the codiff
-- command, which opens the terminal review with --tui.

local PLACEMENTS = { overlay = true, tab = true, split = true, zoomed = true }
local DIRECTIONS = { right = "horizontal", down = "vertical" }
local TERM = "com.superlogical.terminal"
local LABEL = "codiff"

-- A failed Rex call returns nil and an error message.
local function must(res, err)
  if err ~= nil then error(err, 0) end
  return res
end

local function process(id)
  return must(rex.block.call(TERM, "process", { block_id = id }))
end

-- The shells a block runs codiff through, which are in front while their interactive
-- startup files run and while the codiff command finds the terminal review.
local SHELLS = { zsh = true, bash = true, fish = true, sh = true, dash = true, nu = true }
-- The terminal review, as the app bundles it and as a build names it.
local REVIEWS = { ["codiff-tui"] = true, codiff = true }

-- The blocks this action opened that run the review, or still start it.
local function opened()
  local ids = {}
  for _, b in ipairs(must(rex.session.list_blocks{}).blocks or {}) do
    if b.creator_name == TERM and b.label == LABEL then
      local fg = process(b.block_id).foreground
      if fg ~= nil and (REVIEWS[fg.name] or SHELLS[fg.name]) then
        table.insert(ids, b.block_id)
      end
    end
  end
  return ids
end

-- Where the program in the block an action runs from is.
local function cwd_of(ctx)
  if ctx.block_id == nil then return nil end
  local p = process(ctx.block_id)
  return (p.foreground or {}).cwd or (p.child or {}).cwd
end

-- The words of a target as a shell reads them, so a quoted or escaped path with
-- spaces stays one word, as in: "/tmp/my repo" or /tmp/my\ repo.
local function words(text)
  local out, word, started, quote, escaped = {}, {}, false, nil, false
  for c in text:gmatch(".") do
    if escaped then
      -- Within double quotes, a backslash escapes only what it does in a shell.
      if quote == '"' and not c:match('[$`"\\\n]') then table.insert(word, "\\") end
      table.insert(word, c)
      escaped = false
    elseif c == "\\" and quote ~= "'" then
      escaped, started = true, true
    elseif quote ~= nil then
      if c == quote then quote = nil else table.insert(word, c) end
    elseif c == '"' or c == "'" then
      quote, started = c, true
    elseif c:match("%s") then
      if started then
        table.insert(out, table.concat(word))
        word, started = {}, false
      end
    else
      table.insert(word, c)
      started = true
    end
  end
  if quote ~= nil or escaped then error("unfinished quote in: " .. text, 0) end
  if started then table.insert(out, table.concat(word)) end
  return out
end

-- The branches codiff lists in cwd, the default branch first when it is the likely
-- base, or nil when there are none, such as outside a repository.
local function listed_targets(cwd)
  -- Without the block's directory, the list would be of the directory Rex runs in.
  if cwd == nil or rex.exec == nil or rex.ui.pick == nil then return nil end
  local r = rex.exec({ BIN, "--tui", "--targets" }, { cwd = cwd, timeout = 5 })
  if r == nil or not r.ok then return nil end
  local ok, targets = pcall(rex.json.decode, r.stdout)
  if not ok or type(targets) ~= "table" or #targets == 0 then return nil end
  return targets
end

-- What to review, chosen in the command palette from what codiff lists in cwd, or
-- typed: nil when the reviewer cancels, and no words for local changes, also when the
-- palette can't ask.
local function ask_target(cwd)
  if rex.ui == nil or rex.ui.input == nil then return {} end
  local placeholder = "Local changes, or a commit, a branch, a range, or pr 12"
  local targets = listed_targets(cwd)
  local answer, why
  if targets == nil then
    answer, why = rex.ui.input{ title = "Review with Codiff", placeholder = placeholder }
  else
    -- The likely base starts in the field, so Return reviews against it, and an empty
    -- field leaves the local changes, listed first, to Return.
    local items, value = {}, nil
    for i, target in ipairs(targets) do
      items[i] = {
        id = tostring(i),
        title = target.title,
        subtitle = target.subtitle,
        icon = target.icon,
      }
      if target.suggested then value = target.target end
    end
    answer, why = rex.ui.pick{
      title = "Review with Codiff",
      placeholder = placeholder,
      value = value,
      items = items,
      allow_other = true,
    }
    if type(answer) == "table" then
      answer = answer.text
    elseif answer ~= nil then
      -- A branch's name may hold a quote, which isn't read as a shell would.
      local target = targets[tonumber(answer)].target
      if target == "" then return {} end
      return { target }
    end
  end
  if answer == nil then
    if why == "cancelled" then return nil end
    return {}
  end
  return words(answer)
end

local function check_placement(placement)
  if not PLACEMENTS[placement] then
    error("unknown placement " .. tostring(placement)
      .. "; use overlay, tab, split, or zoomed", 0)
  end
end

-- The arguments to start with, less -w when the target gives a walkthrough file, which
-- codiff takes in place of writing one.
local function without_walkthrough_flag(args, target)
  local file = false
  for _, word in ipairs(target) do
    if word == "--walkthrough-file" or word:sub(1, 19) == "--walkthrough-file=" then file = true end
  end
  local kept = {}
  for _, arg in ipairs(args) do
    if not (file and (arg == "-w" or arg == "--walkthrough")) then table.insert(kept, arg) end
  end
  return kept
end

-- Starts the agent in the block the review opens beside when only a shell runs there, so
-- the agent and its review open in one step. A program already in front keeps its keys.
local function start_agent(ctx, agent)
  if agent == nil or ctx.block_id == nil then return end
  local front = process(ctx.block_id).foreground
  if front == nil or not SHELLS[front.name] then return end
  must(rex.block.call(TERM, "write", { block_id = ctx.block_id, data = agent .. "\r" }))
end

-- by_setting lets the walkthrough setting decide on a walkthrough, where the target alone
-- do otherwise.
local function open(ctx, opts, target, by_setting)
  local cwd = opts.cwd or cwd_of(ctx)
  -- The review opens in this pane rather than asking for another.
  local command = { BIN, "--tui", "--here" }
  if by_setting then table.insert(command, "--by-setting") end
  -- The block the review is opened from, such as an agent's, takes its comments.
  if ctx.block_id ~= nil then
    table.insert(command, "--from-block")
    table.insert(command, ctx.block_id)
  end
  for _, arg in ipairs(without_walkthrough_flag(opts.args, target)) do
    table.insert(command, arg)
  end
  for _, word in ipairs(target) do table.insert(command, word) end
  -- The shell flavor gives the review the environment of the reviewer's terminals, such
  -- as EDITOR and the PATH the agents are on, which interactive takes from ~/.zshrc and
  -- the like too. A review that fails within a minute, such as outside a repository, leaves
  -- its terminal open, so the error can be read.
  -- A Rex too old to know interactive passes it over, as it does any option it doesn't
  -- know.
  local node = rex.layout.block{
    flavor = TERM .. ".shell",
    label = LABEL,
    options = {
      command = command,
      cwd = cwd,
      interactive = true,
      exit = { quick_exit_threshold_ms = 60000 },
    },
  }
  if opts.placement == "tab" then
    return must(rex.session.new_window{ window_label = LABEL, layout = node })
  elseif opts.placement == "overlay" then
    return must(rex.session.new_layer{
      bounds = { 0.04, 0.04, 0.92, 0.92 },
      layout = node,
      focus = true,
    })
  end
  local s = must(rex.session.new_split{
    anchor_id = ctx.block_id,
    direction = DIRECTIONS[opts.direction],
    side = "after",
    ratio = 0.5,
    focus = true,
    layout = node,
  })
  if opts.placement == "zoomed" then
    must(rex.session.zoom_block{ block_id = s.block_ids[1], zoom = true })
  end
  return s
end

return function(settings)
  if type(settings) ~= "table" then
    error("settings must be a table, as in: local settings = { }", 0)
  end
  local key = settings.key
  if key == nil then key = "shift+cmd+r" end
  local opts = {
    placement = settings.placement or "split",
    direction = settings.direction or "right",
    args = settings.args or {},
    agent = settings.agent,
  }
  check_placement(opts.placement)
  if not DIRECTIONS[opts.direction] then
    error("unknown direction " .. tostring(opts.direction) .. "; use right or down", 0)
  end
  if type(opts.args) ~= "table" then
    error("args must be a list, as in: args = { \"-w\" }", 0)
  end
  if opts.agent ~= nil and type(opts.agent) ~= "string" then
    error("agent must be a command, as in: agent = \"pi\"", 0)
  end

  local function close(ctx, ids)
    for _, id in ipairs(ids) do
      must(rex.call("block.close", { session_id = ctx.session_id, block_id = id }))
    end
  end

  local function opts_for(args)
    local placement = args.placement or opts.placement
    check_placement(placement)
    return { placement = placement, direction = opts.direction, args = opts.args, cwd = args.cwd }
  end

  rex.action{
    name = "codiff_toggle",
    title = "Toggle Codiff",
    description = "Review changes, with an LLM walkthrough as the settings say, and close the review again",
    category = "Codiff",
    keywords = "diff review git pull request walkthrough",
    args = { placement = "string?", target = "string?", agent = "string?" },
    run = function(ctx, args)
      local ids = opened()
      if #ids > 0 then
        close(ctx, ids)
        return { closed = ids }
      end
      local options = opts_for(args)
      local target
      if args.target ~= nil then
        target = words(args.target)
      else
        -- The list is of the repository the review would open in.
        options.cwd = options.cwd or cwd_of(ctx)
        target = ask_target(options.cwd)
        if target == nil then return end
      end
      start_agent(ctx, args.agent or opts.agent)
      return open(ctx, options, target, true)
    end,
  }

  rex.action{
    name = "codiff_open",
    title = "Open Codiff",
    description = "Review changes, in place of a review Codiff already shows",
    category = "Codiff",
    keywords = "diff review git pull request walkthrough agent",
    args = { placement = "string?", target = "string?", cwd = "string?" },
    run = function(ctx, args)
      local options = opts_for(args)
      local target = words(args.target or "")
      -- The new review opens first, so the block it was asked from, which may be the
      -- review it replaces, can still tell where to open it.
      local ids = opened()
      local result = open(ctx, options, target)
      close(ctx, ids)
      return result
    end,
  }
  if key then rex.bind(key, "codiff_toggle") end
end
