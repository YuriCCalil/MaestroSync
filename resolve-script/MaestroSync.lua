--[[
  MaestroSync — DaVinci Resolve Audio Sync Panel (Studio & Free compatible)
  Installed to: %APPDATA%\Blackmagic Design\DaVinci Resolve\Support\Fusion\Scripts\Utility\MaestroSync.lua
  Menu path: Workspace -> Scripts -> MaestroSync
--]]

local MAESTRO_SYNC_ROOT = [[__MAESTRO_SYNC_ROOT__]]
local NODE_EXE = [[__NODE_EXE__]]

local function getAppDataDir()
  return os.getenv("APPDATA") or ""
end

local function logMsg(msg)
  local logPath = getAppDataDir() .. "\\MaestroSync\\resolve-script.log"
  local f = io.open(logPath, "ab")
  if not f then
    os.execute('cmd /c mkdir "' .. getAppDataDir() .. '\\MaestroSync" >nul 2>&1')
    f = io.open(logPath, "ab")
  end
  if f then
    f:write(os.date("[%Y-%m-%d %H:%M:%S] ") .. tostring(msg) .. "\n")
    f:close()
  end
  print("MaestroSync: " .. tostring(msg))
end

local function readTextFile(filePath)
  local f = io.open(filePath, "rb")
  if not f then return nil end
  local data = f:read("*all")
  f:close()
  return data
end

local function writeTextFile(filePath, content)
  local f = io.open(filePath, "wb")
  if not f then return false end
  f:write(content)
  f:close()
  return true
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

local function jsonExtractNumber(jsonStr, key)
  if not jsonStr then return nil end
  local pattern = '"' .. key .. '"%s*:%s*([%d%.%-]+)'
  local val = string.match(jsonStr, pattern)
  return val and tonumber(val) or nil
end

local function jsonExtractBool(jsonStr, key, defaultVal)
  if not jsonStr then return defaultVal end
  local pattern = '"' .. key .. '"%s*:%s*(true|false)'
  local val = string.match(jsonStr, pattern)
  if val == "true" then return true end
  if val == "false" then return false end
  return defaultVal
end

local function jsonEscape(str)
  local s = tostring(str or "")
  s = string.gsub(s, "\\", "\\\\")
  s = string.gsub(s, '"', '\\"')
  return s
end

local function getLatestJsonPath()
  return getAppDataDir() .. "\\MaestroSync\\latest.json"
end

local function readLatestState()
  local raw = readTextFile(getLatestJsonPath())
  if not raw then return nil end
  return {
    fcpxmlPath = jsonExtractString(raw, "fcpxmlPath"),
    timelineName = jsonExtractString(raw, "timelineName"),
    mode = jsonExtractString(raw, "mode"),
    clipCount = jsonExtractNumber(raw, "clipCount"),
    generatedAt = jsonExtractString(raw, "generatedAt")
  }
end

local function runHidden(...)
  local vbs = MAESTRO_SYNC_ROOT .. "\\scripts\\run-hidden.vbs"
  local parts = { 'wscript.exe //B //NoLogo "' .. vbs .. '"' }
  for _, a in ipairs({...}) do
    local s = tostring(a)
    if string.find(s, " ") or string.find(s, "&") or s == "" then
      table.insert(parts, '"' .. s .. '"')
    else
      table.insert(parts, s)
    end
  end
  local cmd = table.concat(parts, " ")
  logMsg("Executing: " .. cmd)
  return os.execute(cmd)
end

local function showNativePopup(msg)
  local dlgScript = MAESTRO_SYNC_ROOT .. "\\scripts\\resolve-bridge-dialog.ps1"
  runHidden(
    "powershell.exe", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass",
    "-File", dlgScript,
    "-NotifyOnly", tostring(msg)
  )
end

local function importFcpxmlIntoProject(resolveObj, fcpxmlPath, timelineName)
  local pm = resolveObj:GetProjectManager()
  local project = pm and pm:GetCurrentProject()
  if not project then
    return false, "Open a DaVinci Resolve project first."
  end
  local mp = project:GetMediaPool()
  if not mp then
    return false, "Media Pool unavailable."
  end

  local opts = {
    importSourceClips = true
  }
  if timelineName and timelineName ~= "" then
    opts.timelineName = timelineName
  end

  logMsg("Importing FCPXML: " .. tostring(fcpxmlPath) .. " as " .. tostring(opts.timelineName))
  local tl = mp:ImportTimelineFromFile(fcpxmlPath, opts)
  if not tl then
    opts.timelineName = (timelineName or "MaestroSync") .. "_" .. os.date("%H%M%S")
    logMsg("Retry import with unique name: " .. tostring(opts.timelineName))
    tl = mp:ImportTimelineFromFile(fcpxmlPath, opts)
  end

  if tl then
    resolveObj:OpenPage("edit")
    local finalName = tl:GetName() or opts.timelineName or "MaestroSync"
    logMsg("Imported timeline successfully: " .. tostring(finalName))
    return true, "Imported synced timeline: " .. tostring(finalName)
  end

  logMsg("ImportTimelineFromFile failed for: " .. tostring(fcpxmlPath))
  return false, "ImportTimelineFromFile failed. Check FCPXML file:\n" .. tostring(fcpxmlPath)
end

local function syncSelectedClips(resolveObj, mode, muteScratch, reactSegs)
  local pm = resolveObj:GetProjectManager()
  local project = pm and pm:GetCurrentProject()
  if not project then
    return false, "Open a DaVinci Resolve project first."
  end
  local mp = project:GetMediaPool()
  local selected = mp and mp:GetSelectedClips() or {}
  if not selected or #selected < 2 then
    return false, "Select at least 2 clips in the Media Pool first."
  end

  local paths = {}
  for _, clip in ipairs(selected) do
    local fp = clip:GetClipProperty("File Path")
    if fp and fp ~= "" then
      table.insert(paths, '"' .. jsonEscape(fp) .. '"')
    end
  end

  if #paths < 2 then
    return false, "Selected clips must have valid File Path properties (at least 2)."
  end

  local tmpJson = (os.getenv("TEMP") or getAppDataDir()) .. "\\maestrosync_selected.json"
  writeTextFile(tmpJson, "[" .. table.concat(paths, ",") .. "]")

  local tlName = "MaestroSync_" .. os.date("%Y%m%d_%H%M%S")
  local cliPath = MAESTRO_SYNC_ROOT .. "\\src\\cli\\syncCli.js"
  local rc = runHidden(
    NODE_EXE, cliPath,
    "--files-json", tmpJson,
    "--mode", mode or "stacked",
    "--mute-scratch", muteScratch and "true" or "false",
    "--react-segments", reactSegs and "true" or "false",
    "--timeline-name", tlName
  )

  if rc == 0 or rc == true then
    local st = readLatestState()
    if st and st.fcpxmlPath then
      return importFcpxmlIntoProject(resolveObj, st.fcpxmlPath, st.timelineName)
    end
    return false, "Sync finished, but latest.json was not readable."
  end
  return false, "Sync CLI failed (exit " .. tostring(rc) .. "). Use MaestroSync Drop App for detailed progress."
end

-- Entry point
logMsg("MaestroSync.lua invoked.")
local rsv = resolve or (Resolve and Resolve())
if not rsv then
  logMsg("Could not connect to DaVinci Resolve object.")
  showNativePopup("Could not connect to DaVinci Resolve scripting object.")
  return
end

local fus = fusion or rsv:Fusion()
local hasUi = (fus ~= nil and fus.UIManager ~= nil and bmd ~= nil and bmd.UIDispatcher ~= nil)
logMsg("Fusion UIManager available: " .. tostring(hasUi))

if not hasUi then
  -- DaVinci Resolve Free (19.1 / 20 / 21): fusion.UIManager is nil, so present native Windows dialog
  local pm = rsv:GetProjectManager()
  local project = pm and pm:GetCurrentProject()
  local projName = project and project:GetName() or ""
  local mp = project and project:GetMediaPool()
  local selected = mp and mp:GetSelectedClips() or {}
  local selectedCount = selected and #selected or 0

  local outJson = (os.getenv("TEMP") or getAppDataDir()) .. "\\maestrosync_resolve_action.json"
  os.remove(outJson)

  local dlgScript = MAESTRO_SYNC_ROOT .. "\\scripts\\resolve-bridge-dialog.ps1"
  runHidden(
    "powershell.exe", "-NoProfile", "-STA", "-ExecutionPolicy", "Bypass",
    "-File", dlgScript,
    "-LatestJson", getLatestJsonPath(),
    "-ProjectName", projName,
    "-SelectedCount", tostring(selectedCount),
    "-OutJson", outJson
  )

  local raw = readTextFile(outJson)
  if not raw then
    logMsg("Dialog closed without action output.")
    return
  end

  local action = jsonExtractString(raw, "action") or "cancel"
  logMsg("Dialog action selected: " .. tostring(action))

  if action == "import" then
    local st = readLatestState()
    if not st or not st.fcpxmlPath then
      showNativePopup("No MaestroSync export found yet. Run the Drop App first.")
      return
    end
    local ok, msg = importFcpxmlIntoProject(rsv, st.fcpxmlPath, st.timelineName)
    showNativePopup(msg)
  elseif action == "sync_selected" then
    local mode = jsonExtractString(raw, "mode") or "stacked"
    local muteScratch = jsonExtractBool(raw, "muteScratch", true)
    local reactSegs = jsonExtractBool(raw, "reactSegments", true)
    local ok, msg = syncSelectedClips(rsv, mode, muteScratch, reactSegs)
    showNativePopup(msg)
  elseif action == "open_app" then
    local launchScript = MAESTRO_SYNC_ROOT .. "\\scripts\\launch-app.ps1"
    runHidden("powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launchScript)
  end
  return
end

-- DaVinci Resolve Studio: Native Fusion UIManager panel
local ui = fus.UIManager
local disp = bmd.UIDispatcher(ui)

local win = disp:AddWindow({
  ID = "MaestroSyncWin",
  WindowTitle = "MaestroSync — Resolve Audio Sync",
  Geometry = { 260, 180, 480, 380 },
  Spacing = 8,
  ui:VGroup({
    ID = "root",
    Spacing = 8,
    ui:Label({
      ID = "HeaderLabel",
      Text = "MaestroSync (Speech, Songs, Beats & React Segments)",
      Weight = 0,
      StyleSheet = "font-size: 14px; font-weight: bold; color: #fbbf24;"
    }),
    ui:Label({
      ID = "LatestInfoLabel",
      Text = "Checking latest export...",
      WordWrap = true,
      Weight = 0,
      StyleSheet = "color: #cbd5e1; padding: 6px; background-color: #1e1e26; border-radius: 4px;"
    }),
    ui:HGroup({
      Weight = 0,
      Spacing = 8,
      ui:Button({ ID = "BtnImportLatest", Text = "Import Latest Sync into Project" }),
      ui:Button({ ID = "BtnRefresh", Text = "Refresh" })
    }),
    ui:Label({
      Text = "─── Or Sync Selected Media Pool Clips Directly ───",
      Alignment = { AlignHCenter = true },
      Weight = 0,
      StyleSheet = "color: #94a3b8; margin-top: 6px;"
    }),
    ui:HGroup({
      Weight = 0,
      Spacing = 8,
      ui:Label({ Text = "Output Mode:", Weight = 0.35 }),
      ui:ComboBox({ ID = "ComboMode", Weight = 0.65 })
    }),
    ui:CheckBox({
      ID = "ChkMuteScratch",
      Text = "Mute non-master camera scratch audio (-96 dB)",
      Checked = true,
      Weight = 0
    }),
    ui:CheckBox({
      ID = "ChkReactSegments",
      Text = "Auto-detect paused / restarted react segments",
      Checked = true,
      Weight = 0
    }),
    ui:Button({
      ID = "BtnSyncSelected",
      Text = "Sync Selected Media Pool Clips & Import Timeline",
      Weight = 0
    }),
    ui:Button({
      ID = "BtnOpenDropApp",
      Text = "Launch MaestroSync Drop App",
      Weight = 0
    }),
    ui:Label({
      ID = "StatusLabel",
      Text = "Ready.",
      WordWrap = true,
      Weight = 0,
      StyleSheet = "color: #38bdf8;"
    })
  })
})

local itm = win:GetItems()
itm.ComboMode:AddItem("Stacked Multi-Track Timeline")
itm.ComboMode:AddItem("Multicam Clip")

local function refreshLatestLabel()
  local st = readLatestState()
  if st and st.fcpxmlPath then
    itm.LatestInfoLabel.Text = string.format(
      "Latest Sync: %s\nMode: %s | Clips: %s\nFile: %s",
      tostring(st.timelineName or "MaestroSync"),
      tostring(st.mode or "stacked"),
      tostring(st.clipCount or "?"),
      tostring(st.fcpxmlPath)
    )
  else
    itm.LatestInfoLabel.Text = "No Drop App export found yet. Use 'Launch MaestroSync Drop App' or select 2+ clips in Media Pool."
  end
end

function win.On.BtnRefresh.Clicked(ev)
  refreshLatestLabel()
  itm.StatusLabel.Text = "Refreshed."
end

function win.On.BtnImportLatest.Clicked(ev)
  local st = readLatestState()
  if not st or not st.fcpxmlPath then
    itm.StatusLabel.Text = "No latest sync found. Run MaestroSync Drop App first."
    return
  end
  itm.StatusLabel.Text = "Importing FCPXML..."
  local ok, msg = importFcpxmlIntoProject(rsv, st.fcpxmlPath, st.timelineName)
  itm.StatusLabel.Text = msg
end

function win.On.BtnSyncSelected.Clicked(ev)
  local mode = (itm.ComboMode.CurrentIndex == 1) and "multicam" or "stacked"
  local muteScratch = itm.ChkMuteScratch.Checked
  local reactSegs = itm.ChkReactSegments.Checked
  itm.StatusLabel.Text = "Analyzing audio for selected clips..."
  local ok, msg = syncSelectedClips(rsv, mode, muteScratch, reactSegs)
  refreshLatestLabel()
  itm.StatusLabel.Text = msg
end

function win.On.BtnOpenDropApp.Clicked(ev)
  local launchScript = MAESTRO_SYNC_ROOT .. "\\scripts\\launch-app.ps1"
  runHidden("powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launchScript)
  itm.StatusLabel.Text = "Launched MaestroSync Drop App."
end

function win.On.MaestroSyncWin.Close(ev)
  disp:ExitLoop()
end

refreshLatestLabel()
win:Show()
disp:RunLoop()
win:Hide()
