--[[
  MaestroSync - Import Latest (1-Click Importer for DaVinci Resolve Free & Studio)
  Installed to: %APPDATA%\Blackmagic Design\DaVinci Resolve\Support\Fusion\Scripts\Utility\MaestroSync - Import Latest.lua
--]]

local MAESTRO_SYNC_ROOT = [[__MAESTRO_SYNC_ROOT__]]

local function getAppDataDir()
  return os.getenv("APPDATA") or ""
end

local function logMsg(msg)
  local logPath = getAppDataDir() .. "\\MaestroSync\\resolve-script.log"
  local f = io.open(logPath, "ab")
  if f then
    f:write(os.date("[%Y-%m-%d %H:%M:%S] [ImportLatest] ") .. tostring(msg) .. "\n")
    f:close()
  end
  print("MaestroSync ImportLatest: " .. tostring(msg))
end

local function readTextFile(filePath)
  local f = io.open(filePath, "rb")
  if not f then return nil end
  local data = f:read("*all")
  f:close()
  return data
end

local function jsonExtractString(jsonStr, key)
  if not jsonStr then return nil end
  local pattern = '"' .. key .. '"%s*:%s*"([^"]*)"'
  local val = string.match(jsonStr, pattern)
  if val then
    val = string.gsub(val, "\\\\", "\\")
    val = string.gsub(val, '\\"', '"')
  end
  return val
end

local function showPopup(msg)
  local vbs = MAESTRO_SYNC_ROOT .. "\\scripts\\run-hidden.vbs"
  local dlg = MAESTRO_SYNC_ROOT .. "\\scripts\\resolve-bridge-dialog.ps1"
  local cmd = string.format(
    'wscript.exe //B //NoLogo "%s" powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File "%s" -NotifyOnly "%s"',
    vbs, dlg, tostring(msg):gsub('"', "'")
  )
  os.execute(cmd)
end

logMsg("1-Click ImportLatest invoked.")
local rsv = resolve or (Resolve and Resolve())
if not rsv then
  logMsg("Resolve scripting object unavailable.")
  showPopup("Could not connect to DaVinci Resolve.")
  return
end

local raw = readTextFile(getAppDataDir() .. "\\MaestroSync\\latest.json")
if not raw then
  showPopup("No MaestroSync export found yet. Run the Drop App and click Analyze & Sync Audio first.")
  return
end

local fcpxmlPath = jsonExtractString(raw, "fcpxmlPath")
local timelineName = jsonExtractString(raw, "timelineName") or "MaestroSync"
if not fcpxmlPath or fcpxmlPath == "" then
  showPopup("latest.json does not contain an fcpxmlPath.")
  return
end

local pm = rsv:GetProjectManager()
local project = pm and pm:GetCurrentProject()
if not project then
  showPopup("Open a DaVinci Resolve project first.")
  return
end

local mp = project:GetMediaPool()
local opts = { importSourceClips = true, timelineName = timelineName }
local tl = mp and mp:ImportTimelineFromFile(fcpxmlPath, opts)
if not tl and mp then
  opts.timelineName = timelineName .. "_" .. os.date("%H%M%S")
  tl = mp:ImportTimelineFromFile(fcpxmlPath, opts)
end

if tl then
  rsv:OpenPage("edit")
  local msg = "Imported synced timeline: " .. tostring(tl:GetName() or opts.timelineName)
  logMsg(msg)
  showPopup(msg)
else
  local msg = "Failed to import FCPXML:\n" .. tostring(fcpxmlPath)
  logMsg(msg)
  showPopup(msg)
end
