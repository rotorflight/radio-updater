-- What the phases share. Each of them gets this same table through suite.load.
local Tiles = {}

-- The theme's options with their standard values. configure.lua offers them to the pilot.
Tiles.OPTIONS = { battery_warn = 30 }

-- One tile: the box keys every tile of this theme has in common, and what `box` adds to them.
function Tiles.tile(box)
  box.titlepos = "bottom"
  box.titlecolor = COLOR_THEME_DISABLED
  box.textcolor = box.textcolor or WHITE
  box.bgcolor = BLACK
  return box
end

-- The battery in percent. `state.themeConfig` holds the theme's options as the pilot set them.
function Tiles.battery(box, state)
  local options = state and state.themeConfig or Tiles.OPTIONS
  local warn = tonumber(options.battery_warn) or Tiles.OPTIONS.battery_warn
  box.type, box.subtype, box.source = "text", "telemetry", "smartfuel"
  box.unit, box.transform = "%", "floor"
  box.title = "@i18n(widgets.dashboard.battery):upper()@"
  box.thresholds = { { value = warn, textcolor = RED }, { value = 100, textcolor = WHITE } }
  return Tiles.tile(box)
end

return Tiles
