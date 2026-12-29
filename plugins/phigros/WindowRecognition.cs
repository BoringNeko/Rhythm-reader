using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Linq;
using System.Text.RegularExpressions;
using Windows.Media.Ocr;
using Fields = System.Collections.Generic.Dictionary<string, object>;

internal sealed class WindowRecognition {
    private readonly OcrEngine english;
    private readonly List<OcrEngine> titles = new List<OcrEngine>();
    private long lastHash;
    private string scoreText = "", comboText = "";
    private bool hasComboWord;
    private PhiOpenCv vision;
    internal PhiOpenCv Vision {
        get { return vision ?? (vision = new PhiOpenCv()); }
    }

    public WindowRecognition() {
        var languages = OcrEngine.AvailableRecognizerLanguages;
        foreach (string prefix in new[] { "ja", "zh-Hant", "zh-Hans", "en" }) {
            var lang = languages.FirstOrDefault(l => l.LanguageTag.StartsWith(prefix, StringComparison.OrdinalIgnoreCase));
            if (lang == null) continue;
            var engine = OcrEngine.TryCreateFromLanguage(lang);
            if (engine == null) continue;
            titles.Add(engine);
            if (prefix == "en") english = engine;
        }
        if (english == null) english = OcrEngine.TryCreateFromUserProfileLanguages();
        if (english == null) throw new InvalidOperationException("请安装 Windows 英语 OCR 语言包");
        if (titles.Count == 0) titles.Add(english);
    }

    private void ReadHud(Bitmap strip, int split, int maxY) {
        using (var input = WinGraphics.ForOcr(strip)) {
            var result = WinGraphics.Wait(english.RecognizeAsync(input));
            var words = result.Lines.SelectMany(l => l.Words).OrderBy(w => w.BoundingRect.X);
            var score = new List<string>();
            var combo = new List<string>();
            hasComboWord = false;
            foreach (var word in words) {
                var r = word.BoundingRect;
                var text = word.Text.Trim();
                if (r.X + r.Width / 2 >= split) score.Add(text);
                else if (Regex.IsMatch(text, "C[O0]MB|AUT[O0]|PLAY", RegexOptions.IgnoreCase) ||
                         (r.Y + r.Height / 2 > maxY + 4 && !Regex.IsMatch(text, "^[0-9]+$"))) hasComboWord = true;
                else if (r.Y + r.Height / 2 <= maxY + 6) combo.Add(text);
            }
            scoreText = String.Join(" ", score);
            comboText = String.Join(" ", combo);
        }
    }

    public object Analyze(Bitmap src, bool playing, bool scanLine, string debugPath) {
        var timer = Stopwatch.StartNew();
        long hash;
        int ink, split, maxY, scoreGroups, comboGroups;
        string score, combo;
        double scoreConfidence, comboConfidence;
        using (var strip = PhiVisionFast.BuildHudStrip(src, out hash, out ink, out split, out maxY)) {
            if (hash != lastHash) {
                ReadHud(strip, split, maxY);
                lastHash = hash;
            }
        }
        PhiVisionFast.ClassifyHudDigits(src, out score, out scoreConfidence, out combo,
            out comboConfidence, out scoreGroups, out comboGroups);
        using (var small = WinCap.DownscaleWidth(src, 640)) {
            var probe = PhiVisionFast.ProbeGameplayCues(small ?? src, scanLine, playing);
            if (!String.IsNullOrEmpty(debugPath)) {
                try { PhiVisionFast.SaveDebugOverlay(small ?? src, debugPath); } catch (Exception) { }
            }
            var fields = Vision.Analyze(src, timer.Elapsed.TotalMilliseconds);
            fields["scoreText"] = scoreText;
            fields["comboText"] = comboText;
            fields["hasComboWord"] = hasComboWord;
            fields["comboInk"] = ink;
            fields["templateScoreText"] = score;
            fields["templateComboText"] = combo;
            fields["templateScoreConfidence"] = scoreConfidence;
            fields["templateComboConfidence"] = comboConfidence;
            fields["templateScoreGroups"] = scoreGroups;
            fields["templateComboGroups"] = comboGroups;
            fields["hasProgressBar"] = probe.hasProgressBar;
            fields["progressRatio"] = probe.progressRatio;
            fields["lineColor"] = probe.lineColor;
            fields["badMarks"] = probe.badMarks;
            fields["fadeMarks"] = probe.fadeMarks;
            fields["holdMarks"] = probe.holdMarks;
            fields["dragMarks"] = probe.dragMarks;
            fields["noteMarks"] = probe.noteMarks;
            fields["fieldHeight"] = probe.fieldHeight;
            fields["goldPx"] = probe.goldPx;
            fields["cyanPx"] = probe.cyanPx;
            fields["whitePx"] = probe.whitePx;
            return fields;
        }
    }

    // Full-resolution metadata and result crops run on their own thread.
    private string Read(Bitmap crop) {
        if (crop == null) return "";
        using (crop)
        using (var input = WinGraphics.ForOcr(crop)) return WinGraphics.Wait(english.RecognizeAsync(input)).Text.Trim();
    }

    private string[] ReadTitles(Bitmap crop) {
        using (crop)
        using (var input = WinGraphics.ForOcr(crop)) {
            return titles.Select(e => WinGraphics.Wait(e.RecognizeAsync(input)).Text.Trim())
                .Where(s => s.Length > 0).Distinct().ToArray();
        }
    }

    private static void Jacket(Bitmap src, Fields fields, string name, string path, double x, double y, double w, double h) {
        var hash = PhiVisionFast.ComputeVisualHash(src, x, y, w, h);
        if (hash.contrast < 12) return;
        fields[name + "JacketHash"] = hash;
        if (String.IsNullOrEmpty(path)) return;
        using (var crop = src.Clone(new Rectangle((int)(src.Width * x), (int)(src.Height * y),
            (int)(src.Width * w), (int)(src.Height * h)), PixelFormat.Format32bppRgb)) {
            try {
                using (var small = WinCap.DownscaleWidth(crop, 384)) (small ?? crop).Save(path, ImageFormat.Png);
                fields[name + "JacketSaved"] = true;
            } catch (System.Runtime.InteropServices.ExternalException) { }
        }
    }

    private void ReadResult(Bitmap src, Fields fields, string jacketPath, int scale) {
        int groups;
        string[] text;
        double[] confidence;
        var top = Read(PhiVisionFast.PrepareAutoOcrCrop(src, .50, .22, .46, .28, 2));
        var first = Read(PhiVisionFast.PrepareAutoOcrCrop(src, .50, .51, .44, .14, scale));
        var second = Read(PhiVisionFast.PrepareAutoOcrCrop(src, .50, .65, .44, .15, 2));
        fields["resultTopText"] = top;
        fields["resultPgmText"] = first + "\n" + second;
        fields["resultPgmPacked"] = Read(PhiVisionFast.BuildSettlementPgmStrip(src, out groups, out text, out confidence));
        fields["resultPgmGroupCount"] = groups;
        fields["resultColumns"] = text.Select((s, i) => new { text = s, confidence = confidence[i] }).ToArray();
        var all = top + " " + first + " " + second;
        if (groups != 4 && !Regex.IsMatch(all, @"Ac.?ur|Perfect|Max\s*C|Early|Late", RegexOptions.IgnoreCase)) return;
        fields["resultTitleCandidates"] = ReadTitles(PhiVisionFast.PrepareAutoOcrCrop(src, .055, .688, .355, .072, scale));
        fields["resultLevelText"] = Read(PhiVisionFast.PrepareAutoOcrCrop(src, .395, .690, .118, .072, scale));
        Jacket(src, fields, "result", jacketPath, .155, .250, .325, .435);
    }

    public Fields Details(Bitmap src, CaptureOptions options) {
        var fields = new Fields();
        int scale = src.Width >= 1000 ? 2 : 3;
        if (options.readMeta) {
            fields["titleCandidates"] = ReadTitles(PhiVisionFast.PrepareOcrCrop(src, .012, .885, .56, .110, scale, 102, 214, true));
            fields["levelText"] = Read(PhiVisionFast.PrepareOcrCrop(src, .72, .885, .27, .110, 2, 100, 214, true));
        }
        if (options.checkResult) ReadResult(src, fields, options.wantResultCrop ? options.jacketPath : null, scale);
        if (options.checkSongSelect) {
            string diff = Read(PhiVisionFast.PrepareOcrCrop(src, .40, .68, .26, .11, 3, 75, 195, false, false));
            if (Regex.IsMatch(diff, @"\bEZ\b.*\bHD\b|\bHD\b.*\b(IN|AT)\b", RegexOptions.IgnoreCase | RegexOptions.Singleline)) {
                fields["isSongSelect"] = true;
                fields["songSelectTitleCandidates"] = ReadTitles(PhiVisionFast.PrepareOcrCrop(src, .06, .355, .30, .085, scale, 120, 224, false));
                Jacket(src, fields, "songSelect", options.wantSongSelectCrop ? options.jacketPath : null, .545, .230, .335, .425);
            }
        }
        return fields;
    }
}
