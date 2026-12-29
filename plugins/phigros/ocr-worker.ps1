# Ultra-Fast Persistent Windows Native WinRT OCR + Passive BitBlt Capture + Visual Jacket Hash Engine for Phigros
# - Passive Desktop BitBlt on exact GetClientRect (0% window resize lag, strips title bar, <1ms capture)
# - Preserves NATIVE high-res frame for bottom-left TITLE, Settlement P/G/B/M & Jacket Crop/dHash!
# - Auto-detects ALL installed WinRT OCR language packs (ja-JP, zh-Hant, zh-Hans, en-US) and runs multi-lang title OCR
# - Rounded-corner-safe + anti-flash top progress bar detector + all-angle thin judgment-line color probe
# - Offline jacket cropper + 64-bit dHash & 4x4 RGB visual fingerprint for Settlement Left & Song Select Right
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding  = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Runtime.WindowsRuntime

$vision = $null
$visionStatus = @{ visionPath = 'fallback+winrt'; opencvAvailable = $false; opencvError = 'No precompiled worker' }
if ($args[0]) {
    $workerAssembly = [Reflection.Assembly]::LoadFrom($args[0])
    try {
        $vision = [Activator]::CreateInstance($workerAssembly.GetType('PhiOpenCv', $true))
        $visionStatus = $vision.Status()
    } catch {
        $visionStatus.opencvError = $_.Exception.GetBaseException().Message
    }
} else {
    Add-Type -Path (Join-Path $PSScriptRoot 'WinCap.cs') -ReferencedAssemblies System.Drawing
    Add-Type -Path (Join-Path $PSScriptRoot 'PhiVisionFast.cs') -ReferencedAssemblies System.Drawing
}

[void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
[void][Windows.Globalization.Language, Windows.Foundation, ContentType=WindowsRuntime]
[void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
[void][Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Foundation, ContentType=WindowsRuntime]
[void][Windows.Storage.Streams.DataWriter, Windows.Foundation, ContentType=WindowsRuntime]

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await-WinRT($WinRtTask, $ResultType) {
    $netTask = $asTaskGeneric.MakeGenericMethod($ResultType).Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    return $netTask.Result
}

# Auto-detect ALL installed WinRT OCR language packs (auto-enables ja-JP / zh-Hant whenever installed!)
$installedTags = New-Object System.Collections.Generic.List[string]
$ocrEn = $null
$ocrJa = $null
$ocrZhHant = $null
$ocrZhHans = $null

try {
    foreach ($lang in [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages) {
        $tag = [string]$lang.LanguageTag
        if (-not $installedTags.Contains($tag)) { [void]$installedTags.Add($tag) }
        $eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
        if ($null -eq $eng) { continue }
        if ($tag -like 'en*' -and $null -eq $ocrEn) { $ocrEn = $eng }
        elseif ($tag -like 'ja*' -and $null -eq $ocrJa) { $ocrJa = $eng }
        elseif (($tag -like 'zh-Hant*' -or $tag -like 'zh-TW*' -or $tag -like 'zh-HK*') -and $null -eq $ocrZhHant) { $ocrZhHant = $eng }
        elseif (($tag -like 'zh-Hans*' -or $tag -like 'zh-CN*' -or $tag -like 'zh-SG*') -and $null -eq $ocrZhHans) { $ocrZhHans = $eng }
    }
} catch {}

$ocrProfile = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $ocrEn) { $ocrEn = $ocrProfile }

# Ordered multi-language title OCR engines: prefer ja -> zh-Hant -> zh-Hans -> en
$titleEngines = @()
if ($null -ne $ocrJa) { $titleEngines += $ocrJa }
if ($null -ne $ocrZhHant) { $titleEngines += $ocrZhHant }
if ($null -ne $ocrZhHans) { $titleEngines += $ocrZhHans }
if ($null -ne $ocrEn) { $titleEngines += $ocrEn }
if ($titleEngines.Count -eq 0 -and $null -ne $ocrProfile) { $titleEngines += $ocrProfile }

function Invoke-OcrEngine([System.Drawing.Bitmap]$bmp, $eng) {
    if ($null -eq $eng) { return '' }
    $ms = New-Object System.IO.MemoryStream
    $ras = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
    try {
        $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Bmp)
        $bytes = $ms.ToArray()
        $dw = New-Object Windows.Storage.Streams.DataWriter($ras)
        $dw.WriteBytes($bytes)
        [void](Await-WinRT ($dw.StoreAsync()) ([uint32]))
        $ras.Seek(0)
        $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $sbmp = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $res = Await-WinRT ($eng.RecognizeAsync($sbmp)) ([Windows.Media.Ocr.OcrResult])
        $sbmp.Dispose()
        return [string]$res.Text
    } finally {
        $ms.Dispose()
        $ras.Dispose()
    }
}

# Run ALL available title OCR engines (ja / zh-Hant / zh-Hans / en) on one prepared crop (single BMP decode!)
function Invoke-OcrMultiLang([System.Drawing.Bitmap]$bmp) {
    $results = New-Object System.Collections.Generic.List[string]
    if ($titleEngines.Count -eq 0) { return @() }
    $ms = New-Object System.IO.MemoryStream
    $ras = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
    try {
        $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Bmp)
        $bytes = $ms.ToArray()
        $dw = New-Object Windows.Storage.Streams.DataWriter($ras)
        $dw.WriteBytes($bytes)
        [void](Await-WinRT ($dw.StoreAsync()) ([uint32]))
        $ras.Seek(0)
        $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $sbmp = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        try {
            foreach ($eng in $titleEngines) {
                $res = Await-WinRT ($eng.RecognizeAsync($sbmp)) ([Windows.Media.Ocr.OcrResult])
                $txt = ([string]$res.Text).Trim()
                if ($txt -ne '' -and -not $results.Contains($txt)) {
                    [void]$results.Add($txt)
                }
            }
        } finally {
            $sbmp.Dispose()
        }
    } finally {
        $ms.Dispose()
        $ras.Dispose()
    }
    return @($results.ToArray())
}

# Single WinRT OCR call on HUD strip with exact BoundingRect X/Y separation (ZERO COMBO <-> SCORE cross-contamination!)
function Invoke-OcrHudStrip([System.Drawing.Bitmap]$bmp, $eng, [int]$splitX, [int]$comboDigitsMaxY) {
    $empty = @{ hudText = ''; comboText = ''; scoreText = ''; hasComboWord = $false }
    if ($null -eq $eng) { return $empty }
    $ms = New-Object System.IO.MemoryStream
    $ras = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
    try {
        $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Bmp)
        $bytes = $ms.ToArray()
        $dw = New-Object Windows.Storage.Streams.DataWriter($ras)
        $dw.WriteBytes($bytes)
        [void](Await-WinRT ($dw.StoreAsync()) ([uint32]))
        $ras.Seek(0)
        $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $sbmp = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $res = Await-WinRT ($eng.RecognizeAsync($sbmp)) ([Windows.Media.Ocr.OcrResult])
        $sbmp.Dispose()

        $comboList = New-Object System.Collections.Generic.List[object]
        $scoreList = New-Object System.Collections.Generic.List[object]
        $hasComboWord = $false

        foreach ($ln in $res.Lines) {
            foreach ($w in $ln.Words) {
                $wt = ([string]$w.Text).Trim()
                if ($wt -eq '') { continue }
                $rect = $w.BoundingRect
                $cx = $rect.X + ($rect.Width * 0.5)
                $cy = $rect.Y + ($rect.Height * 0.5)
                if ($cx -lt $splitX) {
                    if ($wt -match '(?i)C[O0]MB|AUT[O0]|PLAY' -or ($cy -gt ($comboDigitsMaxY + 4) -and $wt -notmatch '^[0-9]+$')) {
                        $hasComboWord = $true
                    } elseif ($cy -le ($comboDigitsMaxY + 6)) {
                        [void]$comboList.Add([PSCustomObject]@{ x = $rect.X; t = $wt })
                    }
                } else {
                    [void]$scoreList.Add([PSCustomObject]@{ x = $rect.X; t = $wt })
                }
            }
        }

        $comboText = (($comboList | Sort-Object x | ForEach-Object { $_.t }) -join ' ').Trim()
        $scoreText = (($scoreList | Sort-Object x | ForEach-Object { $_.t }) -join ' ').Trim()
        return @{
            hudText = [string]$res.Text
            comboText = $comboText
            scoreText = $scoreText
            hasComboWord = $hasComboWord
        }
    } finally {
        $ms.Dispose()
        $ras.Dispose()
    }
}

$script:lastHudHash = 0L
$script:lastHudText = ''
$script:lastComboText = ''
$script:lastScoreText = ''
$script:lastHasComboWord = $false

function Analyze-Bitmap([System.Drawing.Bitmap]$nativeBmp, $opts, [string]$capMethod = 'obs') {
    $sw = [System.Diagnostics.Stopwatch]::StartNew()

    # Use fast 640-wide working copy for top-bar/line probe & debug overlay, while cropping HUD strip from nativeBmp for crisp digits!
    $workBmp = [WinCap]::DownscaleWidth($nativeBmp, 640)
    $ownsWork = ($null -ne $workBmp)
    if ($null -eq $workBmp) { $workBmp = $nativeBmp }

    try {
        $scanLine = [bool]($opts.scanLineColor)
        $probe = [PhiVisionFast]::ProbeGameplayCues($workBmp, $scanLine, [bool]$opts.scanJudges)

        [long]$hudHash = 0
        [int]$comboInk = 0
        [int]$splitX = 248
        [int]$comboDigitsMaxY = 64
        $hudBmp = [PhiVisionFast]::BuildHudStrip($nativeBmp, [ref]$hudHash, [ref]$comboInk, [ref]$splitX, [ref]$comboDigitsMaxY)
        $hudSkipped = $false
        $hudText = ''
        $comboText = ''
        $scoreText = ''
        $hasComboWord = $false
        $templateScoreText = ''
        $templateComboText = ''
        [double]$templateScoreConfidence = 0
        [double]$templateComboConfidence = 0
        [int]$templateScoreGroups = 0
        [int]$templateComboGroups = 0
        try {
            [PhiVisionFast]::ClassifyHudDigits($nativeBmp, [ref]$templateScoreText, [ref]$templateScoreConfidence, [ref]$templateComboText, [ref]$templateComboConfidence, [ref]$templateScoreGroups, [ref]$templateComboGroups)
        } catch {}
        try {
            if ($hudHash -eq $script:lastHudHash -and -not $opts.forceHud) {
                $hudText = $script:lastHudText
                $comboText = $script:lastComboText
                $scoreText = $script:lastScoreText
                $hasComboWord = $script:lastHasComboWord
                $hudSkipped = $true
            } else {
                $hudRes = Invoke-OcrHudStrip $hudBmp $ocrEn $splitX $comboDigitsMaxY
                $hudText = $hudRes.hudText
                $comboText = $hudRes.comboText
                $scoreText = $hudRes.scoreText
                $hasComboWord = [bool]$hudRes.hasComboWord
                $script:lastHudHash = $hudHash
                $script:lastHudText = $hudText
                $script:lastComboText = $comboText
                $script:lastScoreText = $scoreText
                $script:lastHasComboWord = $hasComboWord
            }
        } finally {
            $hudBmp.Dispose()
        }

        # Native high-res bottom-left TITLE (multi-language OCR + color-note suppression!) & LEVEL
        $titleText = ''
        $titleCandidates = @()
        $levelText = ''
        if ($opts.readMeta) {
            $titleScale = if ($nativeBmp.Width -ge 1000) { 2 } else { 3 }
            $lvlScale = if ($nativeBmp.Width -ge 1000) { 2 } else { 2 }
            $titleBmp = [PhiVisionFast]::PrepareOcrCrop($nativeBmp, 0.012, 0.885, 0.56, 0.110, $titleScale, 102, 214, $true)
            $levelBmp = [PhiVisionFast]::PrepareOcrCrop($nativeBmp, 0.72, 0.885, 0.27, 0.110, $lvlScale, 100, 214, $true)
            try {
                $titleCandidates = @(Invoke-OcrMultiLang $titleBmp)
                if ($titleCandidates.Count -gt 0) { $titleText = $titleCandidates[0] }
                $levelText = Invoke-OcrEngine $levelBmp $ocrEn
            } finally {
                $titleBmp.Dispose()
                $levelBmp.Dispose()
            }
        }

        # Settlement detection + Settlement Left jacket visual hash/crop + Settlement bottom-left title/level
        $resultTopText = ''
        $resultPgmText = ''
        $resultPgmPacked = ''
        $resultPgmGroupCount = 0
        $resultColumns = @()
        $resultTitleCandidates = @()
        $resultLevelText = ''
        $resultJacketHash = $null
        $resultJacketB64 = ''
        if ($opts.checkResult) {
            $pgmScale = if ($nativeBmp.Width -ge 1000) { 2 } else { 3 }
            $topBmp = [PhiVisionFast]::PrepareAutoOcrCrop($nativeBmp, 0.50, 0.22, 0.46, 0.28, 2)
            # Row 1: MaxCombo + Accuracy (auto-contrast at WinRT's optimal ~26px font height)
            $row1Bmp = [PhiVisionFast]::PrepareAutoOcrCrop($nativeBmp, 0.50, 0.51, 0.44, 0.14, $pgmScale)
            # Row 2 labels, fixed slots and an independently segmented OCR strip.
            $row2Bmp = [PhiVisionFast]::PrepareAutoOcrCrop($nativeBmp, 0.50, 0.65, 0.44, 0.15, 2)
            [int]$packedGroups = 0
            [string[]]$slotText = @()
            [double[]]$slotConfidence = @()
            $packedBmp = [PhiVisionFast]::BuildSettlementPgmStrip($nativeBmp, [ref]$packedGroups, [ref]$slotText, [ref]$slotConfidence)
            for ($i = 0; $i -lt 4; $i++) {
                $resultColumns += @{ text = $slotText[$i]; confidence = [Math]::Round($slotConfidence[$i], 3) }
            }
            $resultPgmGroupCount = $packedGroups
            try {
                $resultTopText = Invoke-OcrEngine $topBmp $ocrEn
                $r1Txt = Invoke-OcrEngine $row1Bmp $ocrEn
                $r2Txt = Invoke-OcrEngine $row2Bmp $ocrEn
                $resultPgmText = ($r1Txt + "`n" + $r2Txt).Trim()
                if ($null -ne $packedBmp) {
                    $resultPgmPacked = Invoke-OcrEngine $packedBmp $ocrEn
                }
            } finally {
                $topBmp.Dispose()
                $row1Bmp.Dispose()
                $row2Bmp.Dispose()
                if ($null -ne $packedBmp) { $packedBmp.Dispose() }
            }

            $comboRes = ($resultTopText + ' ' + $resultPgmText)
            $looksSettlement = ($comboRes -match '\d{1,3}\.\d{2}\s*%' -or $comboRes -match 'Ac.?ur|Perfect|Max\s*C') -and ($comboRes -notmatch '\bEZ\b[\s\S]{0,25}\bHD\b[\s\S]{0,25}\bIN\b')
            if ($looksSettlement) {
                # Read pure title (0.055..0.41) & level (0.395..0.515) printed at bottom of Settlement Left jacket card!
                $resTitleScale = if ($nativeBmp.Width -ge 1000) { 2 } else { 3 }
                $resTitleBmp = [PhiVisionFast]::PrepareAutoOcrCrop($nativeBmp, 0.055, 0.688, 0.355, 0.072, $resTitleScale)
                $resLvlBmp = [PhiVisionFast]::PrepareAutoOcrCrop($nativeBmp, 0.395, 0.690, 0.118, 0.072, $resTitleScale)
                try {
                    $resultTitleCandidates = @(Invoke-OcrMultiLang $resTitleBmp)
                    $resultLevelText = Invoke-OcrEngine $resLvlBmp $ocrEn
                } finally {
                    $resTitleBmp.Dispose()
                    $resLvlBmp.Dispose()
                }

                # Compute Settlement Left jacket visual fingerprint (dHash + 4x4 RGB)
                $vh = [PhiVisionFast]::ComputeVisualHash($nativeBmp, 0.155, 0.250, 0.325, 0.435)
                if ($vh.contrast -ge 12) {
                    $resultJacketHash = @{ dhash = $vh.dhash; rgb = $vh.rgb; contrast = $vh.contrast }
                    if ($opts.wantResultCrop) {
                        $resultJacketB64 = [PhiVisionFast]::CropJacketBase64($nativeBmp, 0.155, 0.250, 0.325, 0.435, 384)
                    }
                }
            }
        }

        # Song Select detection (idle only): center-bottom EZ/HD/IN bar + left highlighted title + Song Select RIGHT jacket hash & crop!
        $isSongSelect = $false
        $songSelectTitleCandidates = @()
        $songSelectJacketHash = $null
        $songSelectJacketB64 = ''
        if ($opts.checkSongSelect) {
            # EZ/HD/AT cells have DARK text on WHITE background -> invert=$false keeps dark-on-white crisp for WinRT!
            $diffStrip = [PhiVisionFast]::PrepareOcrCrop($nativeBmp, 0.40, 0.68, 0.26, 0.11, 3, 75, 195, $false, $false)
            try {
                $diffTxt = Invoke-OcrEngine $diffStrip $ocrEn
            } finally {
                $diffStrip.Dispose()
            }
            if ($diffTxt -match '\bEZ\b[\s\S]{0,25}\bHD\b' -or $diffTxt -match '\bHD\b[\s\S]{0,25}\b(IN|AT)\b' -or $resultTopText -match '\bEZ\b[\s\S]{0,25}\bHD\b[\s\S]{0,25}\bIN\b' -or $resultPgmText -match '\bEZ\b[\s\S]{0,25}\bHD\b[\s\S]{0,25}\bIN\b') {
                $isSongSelect = $true
                # Song Select RIGHT jacket visual hash & optional high-res crop
                $svh = [PhiVisionFast]::ComputeVisualHash($nativeBmp, 0.545, 0.230, 0.335, 0.425)
                if ($svh.contrast -ge 12) {
                    $songSelectJacketHash = @{ dhash = $svh.dhash; rgb = $svh.rgb; contrast = $svh.contrast }
                    if ($opts.wantSongSelectCrop) {
                        $songSelectJacketB64 = [PhiVisionFast]::CropJacketBase64($nativeBmp, 0.545, 0.230, 0.335, 0.425, 384)
                    }
                }
                # Read highlighted song title on left song list (exact active highlight row)
                $selTitleScale = if ($nativeBmp.Width -ge 1000) { 2 } else { 3 }
                $selTitleBmp = [PhiVisionFast]::PrepareOcrCrop($nativeBmp, 0.06, 0.355, 0.30, 0.085, $selTitleScale, 120, 224, $false)
                try {
                    $songSelectTitleCandidates = @(Invoke-OcrMultiLang $selTitleBmp)
                } finally {
                    $selTitleBmp.Dispose()
                }
            }
        }

        if ($opts.debugPath) {
            try { [PhiVisionFast]::SaveDebugOverlay($workBmp, [string]$opts.debugPath) } catch {}
        }

        $baseMs = $sw.Elapsed.TotalMilliseconds
        if ($null -ne $vision) {
            $extra = $vision.Analyze($nativeBmp, $baseMs)
        } else {
            $extra = $visionStatus.Clone()
            $extra.timingMs = @{ baseMs = $baseMs; opencvHudMs = 0; opencvEffectsMs = 0; opencvTotalMs = 0; totalMs = $baseMs }
        }
        $sw.Stop()
        $result = @{
            ok = $true
            ms = $sw.ElapsedMilliseconds
            capMethod = $capMethod
            hudSkipped = $hudSkipped
            comboInk = $comboInk
            width = $nativeBmp.Width
            height = $nativeBmp.Height
            progressRatio = $probe.progressRatio
            hasProgressBar = $probe.hasProgressBar
            badMarks = $probe.badMarks
            fadeMarks = $probe.fadeMarks
            holdMarks = $probe.holdMarks
            dragMarks = $probe.dragMarks
            noteMarks = $probe.noteMarks
            fieldHeight = $probe.fieldHeight
            goldPx = $probe.goldPx
            cyanPx = $probe.cyanPx
            whitePx = $probe.whitePx
            lineColor = $probe.lineColor
            hudText = $hudText
            comboText = $comboText
            scoreText = $scoreText
            hasComboWord = $hasComboWord
            templateScoreText = $templateScoreText
            templateComboText = $templateComboText
            templateScoreConfidence = $templateScoreConfidence
            templateComboConfidence = $templateComboConfidence
            templateScoreGroups = $templateScoreGroups
            templateComboGroups = $templateComboGroups
            titleText = $titleText
            titleCandidates = $titleCandidates
            levelText = $levelText
            resultTopText = $resultTopText
            resultPgmText = $resultPgmText
            resultPgmPacked = $resultPgmPacked
            resultPgmGroupCount = $resultPgmGroupCount
            resultColumns = $resultColumns
            resultTitleCandidates = $resultTitleCandidates
            resultLevelText = $resultLevelText
            resultJacketHash = $resultJacketHash
            resultJacketB64 = $resultJacketB64
            isSongSelect = $isSongSelect
            songSelectTitleCandidates = $songSelectTitleCandidates
            songSelectJacketHash = $songSelectJacketHash
            songSelectJacketB64 = $songSelectJacketB64
        }
        foreach ($key in $extra.Keys) { $result[$key] = $extra[$key] }
        return $result
    } finally {
        if ($ownsWork -and $null -ne $workBmp) { $workBmp.Dispose() }
    }
}

$readyPayload = @{ ready = $true; languages = @($installedTags.ToArray()) }
foreach ($key in $visionStatus.Keys) { $readyPayload[$key] = $visionStatus[$key] }
Write-Output ($readyPayload | ConvertTo-Json -Compress)

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $line = $line.Trim()
    if ($line -eq '') { continue }

    try {
        $req = $line | ConvertFrom-Json
        $cmd = [string]$req.cmd

        if ($cmd -eq 'list_windows') {
            $wins = [WinCap]::ListWindows()
            $out = @{ id = $req.id; ok = $true; windows = @($wins | ForEach-Object { @{ hwnd = $_.hwnd; title = $_.title; width = $_.width; height = $_.height } }) }
            Write-Output ($out | ConvertTo-Json -Compress -Depth 4)
        }
        elseif ($cmd -eq 'hash_files') {
            $hashes = @()
            foreach ($f in $req.files) {
                try {
                    if (Test-Path -LiteralPath ([string]$f.path)) {
                        $vh = [PhiVisionFast]::HashImageFile([string]$f.path, [bool]$f.isOfficial)
                        $hashes += @{ key = [string]$f.key; isOfficial = [bool]$f.isOfficial; dhash = $vh.dhash; rgb = $vh.rgb; contrast = $vh.contrast }
                    }
                } catch {}
            }
            $out = @{ id = $req.id; ok = $true; hashes = $hashes }
            Write-Output ($out | ConvertTo-Json -Compress -Depth 5)
        }
        elseif ($cmd -eq 'open_video') {
            [void][Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
            [void][Windows.Media.Editing.MediaClip, Windows.Media.Editing, ContentType=WindowsRuntime]
            [void][Windows.Media.Editing.MediaComposition, Windows.Media.Editing, ContentType=WindowsRuntime]
            $file = Await-WinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync([string]$req.path)) ([Windows.Storage.StorageFile])
            $clip = Await-WinRT ([Windows.Media.Editing.MediaClip]::CreateFromFileAsync($file)) ([Windows.Media.Editing.MediaClip])
            $video = New-Object Windows.Media.Editing.MediaComposition
            [System.Collections.Generic.ICollection[Windows.Media.Editing.MediaClip]].GetMethod('Add').Invoke($video.Clips, @($clip))
            $out = @{ id = $req.id; ok = $true; durationMs = $video.Duration.TotalMilliseconds }
            Write-Output ($out | ConvertTo-Json -Compress)
        }
        elseif (($cmd -in 'analyze_video', 'video-frame') -or
                ($cmd -eq 'analyze' -and $null -ne $req.timeMs -and !$req.img)) {
            $time = [TimeSpan]::FromMilliseconds([double]$req.timeMs)
            $width = [int]$req.opts.width
            $height = [int][Math]::Round($width * 10 / 16)
            $crop = $req.crop
            if ($null -ne $crop) {
                $source = $clip.GetVideoEncodingProperties()
                $width = [int]$source.Width
                $height = [int]$source.Height
                foreach ($key in 'x', 'y', 'w', 'h') {
                    $value = $crop.$key
                    if (($value -isnot [int] -and $value -isnot [long]) -or $value -lt 0 -or $value -gt [int]::MaxValue) {
                        throw 'Invalid video crop coordinates'
                    }
                }
                if ($crop.w -le 0 -or $crop.h -le 0 -or $crop.x -gt ($width - $crop.w) -or $crop.y -gt ($height - $crop.h)) {
                    throw 'Video crop outside source frame'
                }
                $targetW = [int]$req.opts.width
                if (!$targetW) { $targetW = $crop.w }
                $targetH = [Math]::Max(1, [int][Math]::Round($targetW * ([double]$crop.h / $crop.w)))
                if ($targetW -lt 1 -or $targetW -gt 8192 -or $targetH -gt 8192) { throw 'Invalid video output size' }
            }
            $op = $video.GetThumbnailAsync($time, $width, $height, [Windows.Media.Editing.VideoFramePrecision]::NearestFrame)
            $frame = Await-WinRT $op ([Windows.Graphics.Imaging.ImageStream])
            $stream = $null
            $bmp = $null
            $region = $null
            $scaled = $null
            try {
                $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($frame)
                $bmp = New-Object System.Drawing.Bitmap($stream)
                if ($null -eq $crop) {
                    $res = Analyze-Bitmap $bmp $req.opts 'replay'
                } else {
                    if ($bmp.Width -ne $width -or $bmp.Height -ne $height) { throw 'Unexpected video frame size' }
                    $rect = [System.Drawing.Rectangle]::new($crop.x, $crop.y, $crop.w, $crop.h)
                    $region = $bmp.Clone($rect, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
                    $view = $region
                    if ($targetW -ne $region.Width) {
                        $scaled = [System.Drawing.Bitmap]::new($region, $targetW, $targetH)
                        $view = $scaled
                    }
                    if ($req.opts.debugPath) { $req.opts.debugPath = '' }
                    $res = Analyze-Bitmap $view $req.opts 'replay'
                }
                $res.id = $req.id
                Write-Output ($res | ConvertTo-Json -Compress -Depth 5)
            } finally {
                if ($null -ne $scaled) { $scaled.Dispose() }
                if ($null -ne $region) { $region.Dispose() }
                if ($null -ne $bmp) { $bmp.Dispose() }
                if ($null -ne $stream) { $stream.Dispose() }
                $frame.Dispose()
            }
        }
        elseif ($cmd -in 'analyze_base64', 'analyze') {
            $b64 = [string]$req.img
            $comma = $b64.IndexOf(',')
            if ($comma -ge 0) { $b64 = $b64.Substring($comma + 1) }
            $bytes = [Convert]::FromBase64String($b64)
            $ms = New-Object System.IO.MemoryStream(,$bytes)
            $bmp = New-Object System.Drawing.Bitmap($ms)
            try {
                $res = Analyze-Bitmap $bmp $req.opts 'obs'
                $res.id = $req.id
                Write-Output ($res | ConvertTo-Json -Compress -Depth 5)
            } finally {
                $bmp.Dispose()
                $ms.Dispose()
            }
        }
        elseif ($cmd -eq 'capture_window_and_analyze') {
            $o = $req.opts
            $needNative = ($null -ne $o) -and ([bool]$o.readMeta -or [bool]$o.checkResult -or [bool]$o.checkSongSelect)
            # Preserve FULL NATIVE resolution whenever reading title/settlement/song-select; 768-wide fast path on hot 30fps ticks for crisp COMBO/SCORE!
            $maxW = if ($needNative) { 0 } else { 768 }
            $cap = [WinCap]::CaptureClientBitmap([long]$req.hwnd, $maxW)
            if ($cap.skippedResize) {
                $out = @{ id = $req.id; ok = $true; skippedResize = $true; ms = 0; capMethod = 'paused_resize' }
                Write-Output ($out | ConvertTo-Json -Compress)
            } elseif ($null -eq $cap.bitmap) {
                $errMsg = if ($cap.error) { $cap.error } else { 'Window capture failed' }
                $out = @{ id = $req.id; ok = $false; error = $errMsg }
                Write-Output ($out | ConvertTo-Json -Compress)
            } else {
                try {
                    $res = Analyze-Bitmap $cap.bitmap $req.opts $cap.method
                    $res.id = $req.id
                    $res.clientW = $cap.clientW
                    $res.clientH = $cap.clientH
                    Write-Output ($res | ConvertTo-Json -Compress -Depth 5)
                } finally {
                    $cap.bitmap.Dispose()
                }
            }
        }
        elseif ($cmd -eq 'quit') {
            break
        }
        else {
            $out = @{ id = $req.id; ok = $false; error = ('Unknown cmd: ' + $cmd) }
            Write-Output ($out | ConvertTo-Json -Compress)
        }
    } catch {
        $errOut = @{ id = $req.id; ok = $false; error = $_.Exception.GetBaseException().Message }
        Write-Output ($errOut | ConvertTo-Json -Compress)
    }
}
if ($null -ne $vision) { $vision.Dispose() }
