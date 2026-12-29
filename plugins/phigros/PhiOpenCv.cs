using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing.Imaging;
using System.IO;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using Bitmap = System.Drawing.Bitmap;
using Fields = System.Collections.Generic.Dictionary<string, object>;
#if HAS_OPENCV
using OpenCvSharp;
#endif

// Keep all OpenCvSharp types behind a separate JIT boundary. PowerShell loads
// this assembly into its own AppDomain, without the worker's binding redirects.
public sealed class PhiOpenCv : IDisposable {
    internal interface IAnalyzer : IDisposable {
        void Read(Bitmap src, Fields fields, ref double hudMs, ref double effectsMs);
    }

    private static readonly string initializationError;
    private string error;
    private IAnalyzer analyzer;

    static PhiOpenCv() {
        try {
            if (Environment.GetEnvironmentVariable("RHYTHM_READER_OPENCV") == "0") {
                initializationError = "RHYTHM_READER_OPENCV=0";
                return;
            }
#if HAS_OPENCV
            // A host loading the exe as a library never runs WindowWorker.Main.
            if (Assembly.GetEntryAssembly() != typeof(PhiOpenCv).Assembly)
                AppDomain.CurrentDomain.AssemblyResolve += ResolveAssembly;
            foreach (string name in managed) Assembly.LoadFrom(Dependency(name));
            // Load by absolute path even when hosted by powershell.exe.
            const uint dllDirectoryAndSystem32 = 0x00000100 | 0x00000800;
            if (LoadLibraryEx(Dependency("OpenCvSharpExtern"), IntPtr.Zero, dllDirectoryAndSystem32) == IntPtr.Zero) {
                int code = Marshal.GetLastWin32Error();
                throw new InvalidOperationException("OpenCvSharpExtern.dll Win32 " + code + ": " +
                    new System.ComponentModel.Win32Exception(code).Message);
            }
            CvAnalyzer.Initialize();
#else
            initializationError = "Worker built without HAS_OPENCV";
#endif
        } catch (Exception ex) { initializationError = Reason(ex); }
    }

#if HAS_OPENCV
    private static readonly string[] managed = {
        "System.Buffers", "System.Numerics.Vectors", "System.Runtime.CompilerServices.Unsafe", "System.Memory", "OpenCvSharp"
    };
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr LoadLibraryEx(string file, IntPtr reserved, uint flags);

    private static string Dependency(string name) {
        string file = Path.Combine(Path.GetDirectoryName(typeof(PhiOpenCv).Assembly.Location), name + ".dll");
        if (!File.Exists(file)) throw new FileNotFoundException(name + ".dll missing");
        return file;
    }

    internal static Assembly ResolveAssembly(object sender, ResolveEventArgs args) {
        var request = new AssemblyName(args.Name);
        if (Array.IndexOf(managed, request.Name) < 0) return null;
        var owner = args.RequestingAssembly;
        if (owner != typeof(PhiOpenCv).Assembly && (owner == null || Array.IndexOf(managed, owner.GetName().Name) < 0))
            return null;
        return Assembly.LoadFrom(Dependency(request.Name));
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static IAnalyzer CreateAnalyzer() { return new CvAnalyzer(); }
#endif

    private static string Reason(Exception ex) {
        var cause = ex.GetBaseException();
        return cause.GetType().Name + ": " + cause.Message;
    }

    public PhiOpenCv() {
        error = initializationError;
#if HAS_OPENCV
        if (error == null) {
            try { analyzer = CreateAnalyzer(); }
            catch (Exception ex) { error = Reason(ex); }
        }
#endif
    }

    public Fields Status() {
        return new Fields {
            { "visionPath", analyzer == null ? "fallback+winrt" : "opencv+winrt" },
            { "opencvAvailable", analyzer != null }, { "opencvError", error }
        };
    }

    public Fields Analyze(Bitmap src, double baseMs) {
        var fields = Status();
        double hudMs = 0, effectsMs = 0, elapsed = 0;
        if (analyzer != null) {
            var timer = Stopwatch.StartNew();
            try { analyzer.Read(src, fields, ref hudMs, ref effectsMs); }
            catch (Exception ex) {
                error = Reason(ex);
                Dispose();
                fields = Status();
            }
            elapsed = timer.Elapsed.TotalMilliseconds;
        }
        fields["timingMs"] = new {
            baseMs, opencvHudMs = hudMs, opencvEffectsMs = effectsMs,
            opencvTotalMs = elapsed, totalMs = baseMs + elapsed
        };
        return fields;
    }

    public void Dispose() {
        var previous = analyzer;
        analyzer = null;
        if (previous != null) previous.Dispose();
    }
}

#if HAS_OPENCV
internal sealed class CvAnalyzer : PhiOpenCv.IAnalyzer {
    private readonly bool digits = Environment.GetEnvironmentVariable("RHYTHM_READER_OPENCV_DIGITS") != "0";
    private readonly bool effects = Environment.GetEnvironmentVariable("RHYTHM_READER_OPENCV_EFFECTS") != "0";
    private readonly Mat upright = new Mat();
    private readonly Mat gray = new Mat(), ink = new Mat(), labels = new Mat(), stats = new Mat(), centers = new Mat();
    private readonly Mat small = new Mat(), hsv = new Mat(), mask = new Mat(), wrap = new Mat();
    private readonly Mat kernel = Cv2.GetStructuringElement(MorphShapes.Rect, new Size(3, 3));
    private int[] columns = new int[0], interference = new int[0];
    private readonly byte[] normalized = new byte[24 * 36];

    [MethodImpl(MethodImplOptions.NoInlining)]
    internal static void Initialize() {
        Cv2.SetNumThreads(1);
        using (var probe = new Mat(1, 1, MatType.CV_8UC1, Scalar.All(0))) Cv2.CountNonZero(probe);
    }

    public void Read(Bitmap src, Fields fields, ref double hudMs, ref double effectsMs) {
        if (!digits && !effects) return;
        var bounds = new System.Drawing.Rectangle(0, 0, src.Width, src.Height);
        var bd = src.LockBits(bounds, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        try {
            // Negative GDI strides start at the last physical row. Mat requires a positive step.
            IntPtr data = bd.Stride < 0 ? IntPtr.Add(bd.Scan0, (bounds.Height - 1) * bd.Stride) : bd.Scan0;
            using (var view = Mat.FromPixelData(bounds.Height, bounds.Width, MatType.CV_8UC4, data, Math.Abs(bd.Stride))) {
                if (bd.Stride < 0) Cv2.Flip(view, upright, FlipMode.X);
                var frame = bd.Stride < 0 ? upright : view;
                var timer = Stopwatch.StartNew();
                if (digits) {
                    ReadHud(frame, fields);
                    hudMs = timer.Elapsed.TotalMilliseconds;
                }
                if (effects) {
                    timer.Restart();
                    ReadEffects(frame, fields);
                    effectsMs = timer.Elapsed.TotalMilliseconds;
                }
            }
        } finally { src.UnlockBits(bd); }
    }

    // Keep the same source bands as PhiVisionFast. Bright saturated lines are
    // useful occlusion evidence even though they are excluded from the ink.
    private unsafe void Binarize(Mat band) {
        Cv2.CvtColor(band, gray, ColorConversionCodes.BGRA2GRAY);
        Cv2.Threshold(gray, ink, 164, 255, ThresholdTypes.Binary);
        int w = ink.Cols, h = ink.Rows, stride = (int)ink.Step();
        if (columns.Length < w) {
            columns = new int[w];
            interference = new int[w];
        }
        Array.Clear(columns, 0, w);
        Array.Clear(interference, 0, w);
        byte* first = ink.DataPointer;
        for (int y = 0; y < h; y++) {
            byte* src = (byte*)band.Ptr(y), row = first + y * stride;
            int bright = 0;
            for (int x = 0; x < w; x++, src += 4) {
                if (row[x] == 0) continue;
                bright++;
                int saturation = Math.Max(src[0], Math.Max(src[1], src[2])) - Math.Min(src[0], Math.Min(src[1], src[2]));
                if (saturation > 44) {
                    row[x] = 0;
                    interference[x]++;
                } else columns[x]++;
            }
            if (bright < w * .58) continue;
            for (int x = 0; x < w; x++) {
                if (row[x] != 0) { row[x] = 0; interference[x]++; }
            }
        }
        // A translucent line can be darker than the ink. Look for the
        // same narrow ridge in both margins without erasing the digit.
        byte* top = (byte*)gray.Ptr(1), bottom = (byte*)gray.Ptr(h - 2);
        int radius = Math.Max(3, h / 8);
        for (int x = 0; x < w; x++) {
            if (x >= radius && x + radius < w && top[x] >= 110 && bottom[x] >= 110 &&
                top[x] - Math.Max(top[x - radius], top[x + radius]) >= 30 &&
                bottom[x] - Math.Max(bottom[x - radius], bottom[x + radius]) >= 30) interference[x] = h;
            if (columns[x] < h * .88 || first[stride + x] == 0 || first[(h - 2) * stride + x] == 0) continue;
            interference[x] = h;
            for (int y = 0; y < h; y++) first[y * stride + x] = 0;
        }
    }

    // Build a horizontal projection of accepted components. Overlapping
    // fragments share a column range, touching glyphs split at a local valley.
    private unsafe List<Rect> Segment(int height, bool score) {
        int count = Cv2.ConnectedComponentsWithStats(ink, labels, stats, centers);
        int w = ink.Cols;
        Array.Clear(columns, 0, w);
        for (int i = 1; i < count; i++) {
            int* box = (int*)stats.Ptr(i);
            if (box[4] < Math.Max(2, height * height / 60) || box[3] < height * .18 ||
                box[3] > height * 1.55 || box[2] > height * (score ? 7 : 4.5)) continue;
            for (int y = box[1]; y < box[1] + box[3]; y++) {
                int* row = (int*)labels.Ptr(y);
                for (int x = box[0]; x < box[0] + box[2]; x++) if (row[x] == i) columns[x]++;
            }
        }
        var boxes = new List<Rect>();
        int gap = Math.Max(1, height / 12);
        for (int x = 0; x < w; x++) {
            if (columns[x] == 0) continue;
            int start = x, end = x;
            while (x + 1 < w && (x - end < gap || (x - end <= height / 5 && interference[x] >= height))) {
                x++;
                if (columns[x] > 0) end = x;
            }
            while (end - start + 1 > height * 1.12) {
                int pieces = Math.Max(2, (int)Math.Round((end - start + 1) / (height * .93)));
                int mid = start + (end - start + 1) / pieces;
                int cut = mid;
                for (int k = mid - height / 5; k <= mid + height / 5; k++) {
                    if (columns[k] < columns[cut]) cut = k;
                }
                AddGlyph(boxes, start, cut - 1, height);
                start = cut;
            }
            AddGlyph(boxes, start, end, height);
        }
        if (boxes.Count > 0) {
            int seed = boxes.Count - 1;
            if (!score) {
                for (int i = 0; i < boxes.Count; i++) {
                    if (Math.Abs(boxes[i].X * 2 + boxes[i].Width - w) <
                        Math.Abs(boxes[seed].X * 2 + boxes[seed].Width - w)) seed = i;
                }
            }
            int left = seed, right = seed;
            while (left > 0 && boxes[left].Left - boxes[left - 1].Right < height * .7) left--;
            while (right + 1 < boxes.Count && boxes[right + 1].Left - boxes[right].Right < height * .7) right++;
            if (!score && Math.Abs(boxes[left].Left + boxes[right].Right - w) > height * .75) boxes.Clear();
            else {
                boxes.RemoveRange(right + 1, boxes.Count - right - 1);
                boxes.RemoveRange(0, left);
            }
        }
        return boxes;
    }

    private unsafe void AddGlyph(List<Rect> boxes, int start, int end, int height) {
        int top = ink.Rows, bottom = -1, area = 0;
        for (int y = 0; y < ink.Rows; y++) {
            byte* row = (byte*)ink.Ptr(y);
            for (int x = start; x <= end; x++) {
                if (row[x] == 0) continue;
                top = Math.Min(top, y);
                bottom = y;
                area++;
            }
        }
        int width = end - start + 1, rows = bottom - top + 1;
        if (rows >= height * .55 && rows <= height * 1.5 && width >= rows * .14 && width <= rows * 1.25 &&
            area > height * height * .045) boxes.Add(new Rect(start, top, width, rows));
    }

    private struct Match {
        public char digit;
        public double confidence;
    }

    // Two enclosed regions survive small changes of scale better than the
    // outer corners of an 8, which can resemble a 3, 5 or 9 at HUD size.
    private bool HasDoubleLoop(Rect box) {
        Point[][] contours;
        HierarchyIndex[] hierarchy;
        using (var glyph = new Mat(ink, box)) {
            Cv2.FindContours(glyph, out contours, out hierarchy, RetrievalModes.CComp, ContourApproximationModes.ApproxSimple);
        }
        bool top = false, bottom = false;
        for (int i = 0; i < contours.Length; i++) {
            if (hierarchy[i].Parent < 0 || Cv2.ContourArea(contours[i]) < box.Width * box.Height * .06) continue;
            var bounds = Cv2.BoundingRect(contours[i]);
            if (bounds.Bottom <= box.Height * .65) top = true;
            if (bounds.Top >= box.Height * .35) bottom = true;
        }
        return top && bottom;
    }

    private unsafe Match[] Classify(Rect box) {
        int stride = (int)ink.Step();
        byte* data = ink.DataPointer + box.Top * stride + box.Left;
        for (int y = 0; y < 36; y++) {
            byte* row = data + ((2 * y + 1) * box.Height / 72) * stride;
            for (int x = 0; x < 24; x++) {
                normalized[y * 24 + x] = (byte)(row[(2 * x + 1) * box.Width / 48] >> 7);
            }
        }
        var best = new Match[3];
        var templates = PhiVisionFast.GetHudDigitTemplates();
        for (int d = 0; d < 10; d++) {
            var template = templates[d];
            int diff = 0;
            for (int i = 0; i < normalized.Length; i++) diff += normalized[i] ^ template[i];
            double confidence = 1 - 1.55 * diff / normalized.Length;
            if (box.Width < box.Height * .43 && d != 1) confidence -= .24;
            if (d == 1 && box.Width > box.Height * .58) confidence -= .18;
            if (d == 8 && confidence >= .35 && HasDoubleLoop(box)) confidence = Math.Min(1, confidence + .12);
            var match = new Match { digit = (char)('0' + d), confidence = Math.Max(.001, confidence) };
            for (int rank = 0; rank < best.Length; rank++) {
                if (match.confidence <= best[rank].confidence) continue;
                var next = best[rank];
                best[rank] = match;
                match = next;
            }
        }
        return best;
    }

    // The two highest scoring single substitutions cover both a second
    // ambiguous position and a possible third choice at the weakest position.
    private static object[] Alternatives(char[] digits, Match[][] matches, double confidence) {
        var alternatives = new List<object>();
        int previous = -1;
        for (int rank = 1; rank <= 2; rank++) {
            int index = -1;
            Match replacement = new Match();
            double loss = Double.MaxValue;
            for (int i = 0; i < digits.Length; i++) {
                var candidate = matches[i][i == previous ? 2 : 1];
                double delta = matches[i][0].confidence - candidate.confidence;
                if (delta >= loss) continue;
                index = i;
                loss = delta;
                replacement = candidate;
            }
            var text = (char[])digits.Clone();
            text[index] = replacement.digit;
            alternatives.Add(new { text = new string(text), confidence = Math.Round(Math.Max(0, confidence - loss / 7), 4) });
            previous = index;
        }
        return alternatives.ToArray();
    }

    private void ReadDigits(Mat frame, Fields fields, bool score) {
        int x = (int)Math.Round(frame.Cols * (score ? .760 : .420));
        int y = (int)Math.Round(frame.Rows * .016);
        int width = Math.Min(frame.Cols - x, (int)Math.Round(frame.Cols * (score ? .235 : .160)));
        int height = (int)Math.Round(frame.Rows * (score ? .082 : .066));
        int glyphHeight = Math.Max(4, (int)Math.Round(frame.Rows * (score ? .034 : .048)));
        var boxes = new List<Rect>();
        if (height >= 4 && width >= 4) {
            using (var band = new Mat(frame, new Rect(x, y, width, height))) Binarize(band);
            boxes = Segment(glyphHeight, score);
        }
        int n = (score ? boxes.Count == 7 : boxes.Count <= 4) ? boxes.Count : 0;
        var digits = new char[n];
        var matches = new Match[n][];
        var confidences = new double[score ? 7 : n];
        var occluded = new List<int>();
        double total = 0;
        for (int i = 0; i < n; i++) {
            var box = boxes[i];
            var choices = matches[i] = Classify(box);
            bool covered = false;
            for (int k = box.Left; k < box.Right; k++) {
                if (interference[k] >= glyphHeight * .35) covered = true;
            }
            if (covered) occluded.Add(i);
            digits[i] = choices[0].confidence < .35 ? '?' : choices[0].digit;
            confidences[i] = Math.Round(choices[0].confidence * (covered ? .8 : 1), 4);
            total += confidences[i];
        }
        string prefix = score ? "opencvScore" : "opencvCombo";
        double confidence = n == 0 ? 0 : total / n;
        fields[prefix + "Text"] = new string(digits);
        fields[prefix + "Confidence"] = Math.Round(confidence, 4);
        fields[prefix + "DigitConfidences"] = confidences;
        fields[prefix + "Occluded"] = occluded.ToArray();
        if (!score) fields["opencvComboGroups"] = boxes.Count;
        else fields["opencvScoreAlt"] = n == 7 && Array.IndexOf(digits, '?') == -1
            ? Alternatives(digits, matches, confidence) : new object[0];
    }

    private void ReadHud(Mat frame, Fields fields) {
        ReadDigits(frame, fields, true);
        ReadDigits(frame, fields, false);
    }

    private void ReadEffects(Mat frame, Fields fields) {
        int height = Math.Max(1, (int)Math.Round(frame.Rows * 640.0 / frame.Cols));
        Cv2.Resize(frame, small, new Size(640, height), 0, 0, InterpolationFlags.Linear);
        // BGR2HSV also accepts BGRA and ignores alpha.
        Cv2.CvtColor(small, hsv, ColorConversionCodes.BGR2HSV);
        var marks = new List<int[]>();
        Cv2.InRange(hsv, new Scalar(0, 74, 48), new Scalar(11, 255, 255), mask);
        Cv2.InRange(hsv, new Scalar(164, 74, 48), new Scalar(179, 255, 255), wrap);
        Cv2.BitwiseOr(mask, wrap, mask);
        fields["opencvRedCandidates"] = Contours(marks);
        fields["opencvBadMarks"] = marks;
        Cv2.InRange(hsv, new Scalar(86, 85, 95), new Scalar(118, 255, 220), mask);
        fields["opencvFadeMarks"] = Contours(null);
        ReadLine(fields);
    }

    private List<object> Contours(List<int[]> badMarks) {
        var result = new List<object>();
        bool red = badMarks != null;
        Cv2.MorphologyEx(mask, mask, MorphTypes.Open, kernel);
        Cv2.MorphologyEx(mask, mask, MorphTypes.Close, kernel);
        Point[][] contours;
        HierarchyIndex[] hierarchy;
        Cv2.FindContours(mask, out contours, out hierarchy, RetrievalModes.External, ContourApproximationModes.ApproxSimple);
        foreach (var contour in contours) {
            if (contour.Length < 3) continue;
            double area = Cv2.ContourArea(contour);
            if (area < (red ? 80 : 28) || area > (red ? 1050 : 520)) continue;
            var rect = Cv2.MinAreaRect(contour);
            double w = Math.Max(rect.Size.Width, rect.Size.Height);
            double h = Math.Min(rect.Size.Width, rect.Size.Height);
            if (w < (red ? 28 : 15) || w > 108 || h < 2 || h > 22) continue;
            double aspect = w / h, fillRatio = area / (w * h);
            if (aspect < (red ? 2.8 : 1.6) || fillRatio < .42) continue;
            int x = (int)Math.Round(rect.Center.X), y = (int)Math.Round(rect.Center.Y);
            if (x < 12 || x >= 628 || y < hsv.Rows * .1 || y >= hsv.Rows * .91) continue;
            double angle = rect.Angle + (rect.Size.Width < rect.Size.Height ? 90 : 0);
            if (angle >= 90) angle -= 180;
            if (angle < -90) angle += 180;
            var center = small.Get<Vec4b>(y, x);
            int redness = center.Item2 - Math.Max(center.Item0, center.Item1);
            if (red) {
                if (redness < 20) continue;
                badMarks.Add(new[] { x, y });
            }
            result.Add(new {
                x, y, w = Math.Round(w, 2), h = Math.Round(h, 2), area, angle = Math.Round(angle, 2),
                aspect = Math.Round(aspect, 2), redness, fillRatio = Math.Round(fillRatio, 3)
            });
        }
        return result;
    }

    // Stagger samples so a horizontal, vertical or rotating thin line can
    // cross the sampling grid. Reject bright fills by checking both sides.
    private unsafe void ReadLine(Fields fields) {
        int gold = 0, cyan = 0, white = 0;
        int dy = 4 * (int)hsv.Step();
        for (int y = Math.Max(4, hsv.Rows * 14 / 100); y < Math.Min(hsv.Rows - 4, hsv.Rows * 86 / 100); y++) {
            byte* row = (byte*)hsv.Ptr(y);
            for (int x = 51 + (4 * y) % 9; x < 589; x += 9) {
                byte* p = row + x * 3;
                int v = p[2];
                if (v < 225) continue;
                if ((p[2 - dy] > v - 32 || p[2 + dy] > v - 32) &&
                    (p[2 - 12] > v - 32 || p[2 + 12] > v - 32)) continue;
                int hue = p[0], s = p[1];
                if (hue >= 19 && hue <= 36 && s >= 35 && s <= 140) gold++;
                else if (hue >= 85 && hue <= 105 && s >= 40 && s <= 150) cyan++;
                else if (v >= 238 && s <= 15) white++;
            }
        }
        string color = "none";
        if (gold >= 18 && gold >= cyan * 2) color = "gold";
        else if (cyan >= 18 && cyan >= gold * 2) color = "cyan";
        else if (white >= 30 && cyan < 15 && gold < 15) color = "white";
        fields["opencvLineColor"] = color;
        fields["opencvGoldPx"] = gold;
        fields["opencvCyanPx"] = cyan;
        fields["opencvWhitePx"] = white;
    }

    public void Dispose() {
        upright.Dispose();
        gray.Dispose(); ink.Dispose(); labels.Dispose(); stats.Dispose(); centers.Dispose();
        small.Dispose(); hsv.Dispose(); mask.Dispose(); wrap.Dispose(); kernel.Dispose();
    }
}
#endif
