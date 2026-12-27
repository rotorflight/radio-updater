local suite = ...
local Tiles = suite.load("tiles.lua")
local tile = Tiles.tile

return {
  layout = { cols = 2, rows = 2, padding = 2, bgcolor = BLACK },
  boxes = function(_, state)
    return {
      tile({ col = 1, row = 1, type = "text", subtype = "telemetry", source = "rpm", unit = "rpm", transform = "floor",
        title = "@i18n(widgets.dashboard.rpm):upper()@" }),
      Tiles.battery({ col = 2, row = 1 }, state),
      tile({ col = 1, row = 2, type = "text", subtype = "telemetry", source = "current", unit = "A", transform = "floor",
        title = "@i18n(widgets.dashboard.current):upper()@" }),
      tile({ col = 2, row = 2, type = "time", subtype = "flight",
        title = "@i18n(widgets.dashboard.timer):upper()@" }),
    }
  end,
}
