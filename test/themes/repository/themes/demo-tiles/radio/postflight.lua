local suite = ...
local tile = suite.load("tiles.lua").tile

return {
  layout = { cols = 2, rows = 2, padding = 2, bgcolor = BLACK },
  boxes = {
    tile({ col = 1, row = 1, type = "text", subtype = "stats", source = "voltage", stattype = "min", decimals = 1, unit = "V",
      title = "@i18n(widgets.dashboard.min_voltage):upper()@" }),
    tile({ col = 2, row = 1, type = "text", subtype = "stats", source = "current", stattype = "max", unit = "A",
      transform = "floor", title = "@i18n(widgets.dashboard.max_current):upper()@" }),
    tile({ col = 1, row = 2, type = "text", subtype = "stats", source = "rpm", stattype = "max", unit = "rpm",
      transform = "floor", title = "@i18n(widgets.dashboard.rpm_max):upper()@" }),
    tile({ col = 2, row = 2, type = "time", subtype = "flight",
      title = "@i18n(widgets.dashboard.timer):upper()@" }),
  },
}
