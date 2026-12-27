-- The theme's settings page. The suite loads and saves the options; the page draws what it likes,
-- with the suite's rows (`controls`), pictures of its own, or both.
local suite = ...
local OPTIONS = suite.load("tiles.lua").OPTIONS

return function()
  local M = { offlineEdit = true }

  function M.build(ctx)
    local options, controls = ctx.options.load(OPTIONS), ctx.controls
    local children, x, y, w = ctx.children, ctx.x, ctx.y, ctx.w
    controls.appendSectionHeader(children, x, y, w, "@i18n(theme.battery_tile)@", true, function() end)
    controls.appendNumberField(children, x, y + controls.SECTION_H, w, "@i18n(widgets.dashboard.warning)@", {
      min = 5,
      max = 50,
      suffix = "%",
      get = function() return tonumber(options.battery_warn) or OPTIONS.battery_warn end,
      set = function(value) options.battery_warn = value end,
    })
  end

  function M.onSave(ctx)
    return ctx.options.save({ battery_warn = ctx.options.load(OPTIONS).battery_warn })
  end

  return M
end
