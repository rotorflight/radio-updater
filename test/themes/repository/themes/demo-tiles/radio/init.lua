-- The theme's manifest for the suite: its name, the version of the suite's theme contract it needs,
-- and the file for each phase of a flight.
return {
  name = "Demo Tiles",
  contract = 1,
  preflight = "preflight.lua",
  inflight = "inflight.lua",
  postflight = "postflight.lua",
  configure = "configure.lua",
}
