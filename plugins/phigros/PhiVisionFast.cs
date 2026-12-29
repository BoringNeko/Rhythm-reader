using System;
using System.IO;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class PhiVisionFast {
    [ThreadStatic] private static byte[] scratch;
    private static byte[] PixelBuffer(int bytes) {
        if (scratch == null || scratch.Length < bytes) scratch = new byte[bytes];
        return scratch;
    }
    // The digit bands include padding above and below the glyphs. A bright
    // column spanning both margins is a judgement line, often read as '1'.
    private static void PrepareHudDigits(byte[] pixels, int stride, int left, int top, int width, int height) {
        for (int x = left; x < left + width; x++) {
            int start = top * stride + x * 4;
            int ink = 0;
            for (int y = 0, i = start; y < height; y++, i += stride) {
                int b = pixels[i], g = pixels[i + 1], r = pixels[i + 2];
                int luma = (r * 77 + g * 150 + b * 29) >> 8;
                int sat = Math.Max(r, Math.Max(g, b)) - Math.Min(r, Math.Min(g, b));
                int inv = sat > 44 && luma < 240 ? 255 : Math.Max(0, Math.Min(255, (212 - luma) * 255 / 84));
                pixels[i] = pixels[i + 1] = pixels[i + 2] = (byte)inv;
                pixels[i + 3] = 255;
                if (inv < 145) ink++;
            }
            if (ink < height * 0.90 || pixels[start + stride] >= 145 || pixels[start + (height - 2) * stride] >= 145) continue;
            for (int y = 0, i = start; y < height; y++, i += stride) {
                pixels[i] = pixels[i + 1] = pixels[i + 2] = 255;
            }
        }
    }

    // Ultra-accurate single-line HUD strip tailored to WinRT OCR's sweet spot (26-28px height + "500" numeric anchor!):
    // - Left half (x=[0..240]): Tight-trimmed COMBO digits scaled to 26px + crisp "500" Segoe UI prefix!
    //   Fixes WinRT OCR dropping isolated 1-2 digit combos (3..99): "7" -> "5007", "19" -> "50019", "742" -> "500742"!
    // - Right half (x=[290..580]): Crisp 28px 7-digit SCORE crop (zero COMBO <-> SCORE cross-contamination via splitX!).
    public static Bitmap BuildHudStrip(Bitmap src, out long pixelHash, out int comboInk, out int splitX, out int comboDigitsMaxY) {
        int cw = 240, gap = 50, sw = 290, h = 68;
        splitX = cw + (gap / 2);
        comboDigitsMaxY = h;

        // Stop above the COMBO subtitle so its letters cannot join the digits.
        int cSx = Math.Max(0, (int)Math.Round(src.Width * 0.420));
        int cSy = Math.Max(0, (int)Math.Round(src.Height * 0.016));
        int cSw = Math.Max(8, Math.Min(src.Width - cSx, (int)Math.Round(src.Width * 0.160)));
        int cSh = Math.Max(8, Math.Min(src.Height - cSy, (int)Math.Round(src.Height * 0.066)));

        int cTmpW = cSw * 2;
        int cTmpH = cSh * 2;
        int cInk = 0;
        int cMinX = cTmpW, cMaxX = -1, cMinY = cTmpH, cMaxY = -1;
        bool hasValidComboBlob = false;

        Bitmap cTmp = new Bitmap(cTmpW, cTmpH, PixelFormat.Format32bppArgb);
        try {
            using (var gc = Graphics.FromImage(cTmp)) {
                gc.Clear(Color.White);
                gc.InterpolationMode = InterpolationMode.HighQualityBicubic;
                gc.DrawImage(src, new Rectangle(0, 0, cTmpW, cTmpH), new Rectangle(cSx, cSy, cSw, cSh), GraphicsUnit.Pixel);
            }

            var cbd = cTmp.LockBits(new Rectangle(0, 0, cTmpW, cTmpH), ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
            try {
                int cBytes = Math.Abs(cbd.Stride) * cTmpH;
                byte[] cBuf = PixelBuffer(cBytes);
                Marshal.Copy(cbd.Scan0, cBuf, 0, cBytes);
                PrepareHudDigits(cBuf, cbd.Stride, 0, 0, cTmpW, cTmpH);
                int[] colInk = new int[cTmpW];
                for (int y = 0; y < cTmpH; y++) {
                    int row = y * cbd.Stride;
                    for (int x = 0; x < cTmpW; x++) {
                        if (cBuf[row + x * 4] < 145) {
                            cInk++;
                            colInk[x]++;
                        }
                    }
                }
                Marshal.Copy(cBuf, 0, cbd.Scan0, cBytes);

                // Find tight digit cluster around horizontal center (ignores stray notes near left/right crop borders!)
                int midX = cTmpW / 2;
                int leftEdge = -1, rightEdge = -1;
                // Find the ink band closest to center (Phigros COMBO is strictly horizontally centered!)
                int seedX = -1;
                for (int d = 0; d < cTmpW / 2; d++) {
                    if (midX - d >= 0 && colInk[midX - d] >= 2) { seedX = midX - d; break; }
                    if (midX + d < cTmpW && colInk[midX + d] >= 2) { seedX = midX + d; break; }
                }
                if (seedX >= 0) {
                    int maxIntraDigitGap = Math.Max(14, (int)(cTmpH * 0.42));
                    leftEdge = seedX;
                    int gapRun = 0;
                    for (int x = seedX; x >= 0; x--) {
                        if (colInk[x] >= 2) { leftEdge = x; gapRun = 0; }
                        else if (++gapRun > maxIntraDigitGap) break;
                    }
                    rightEdge = seedX;
                    gapRun = 0;
                    for (int x = seedX; x < cTmpW; x++) {
                        if (colInk[x] >= 2) { rightEdge = x; gapRun = 0; }
                        else if (++gapRun > maxIntraDigitGap) break;
                    }
                    cMinX = leftEdge;
                    cMaxX = rightEdge;
                    // Recompute vertical bounds ONLY inside [cMinX..cMaxX]
                    cMinY = cTmpH; cMaxY = -1;
                    for (int y = 0; y < cTmpH; y++) {
                        int row = y * cbd.Stride;
                        int rCount = 0;
                        for (int x = cMinX; x <= cMaxX; x++) {
                            if (cBuf[row + x * 4] < 145) rCount++;
                        }
                        if (rCount >= 2) {
                            if (y < cMinY) cMinY = y;
                            if (y > cMaxY) cMaxY = y;
                        }
                    }
                    int gw = cMaxX - cMinX + 1;
                    int gh = cMaxY - cMinY + 1;
                    // Reject full-height vertical judgment lines slicing through the crop (minY==0 && maxY==cTmpH-1 && narrow)!
                    bool isVerticalLine = (cMinY <= 1 && cMaxY >= cTmpH - 2 && gw < gh * 0.45);
                    if (cInk >= 18 && gw >= 4 && gh >= 8 && !isVerticalLine) {
                        hasValidComboBlob = true;
                    }
                }
            } finally {
                cTmp.UnlockBits(cbd);
            }

            // 2. Build final 580x68 HUD strip: "500" + trimmed 26px COMBO (left) + 28px SCORE (right)
            var dst = new Bitmap(cw + gap + sw, h, PixelFormat.Format32bppArgb);
            int sSx = Math.Max(0, (int)Math.Round(src.Width * 0.760));
            int sSy = Math.Max(0, (int)Math.Round(src.Height * 0.016));
            int sSw = Math.Max(8, Math.Min(src.Width - sSx, (int)Math.Round(src.Width * 0.235)));
            int sSh = Math.Max(8, Math.Min(src.Height - sSy, (int)Math.Round(src.Height * 0.082)));

            // Scale SCORE cleanly to ~52px box (giving ~28px crisp digits)
            double sScale = Math.Min((double)(sw - 20) / sSw, (double)(h - 16) / sSh);
            int sDw = Math.Max(8, (int)Math.Round(sSw * sScale));
            int sDh = Math.Max(8, (int)Math.Round(sSh * sScale));
            int sDx = cw + gap + (sw - sDw) / 2;
            int sDy = (h - sDh) / 2;

            using (var g = Graphics.FromImage(dst)) {
                g.Clear(Color.White);
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAlias;

                if (hasValidComboBlob) {
                    int targetH = 26;
                    int gw = cMaxX - cMinX + 1;
                    int gh = cMaxY - cMinY + 1;
                    double scaleY = (double)targetH / gh;
                    int nw = Math.Min(cw - 86, Math.Max(5, (int)Math.Round(gw * scaleY)));
                    int nh = targetH;
                    int dy = (h - nh) / 2;
                    using (var font = new Font("Segoe UI", (float)(targetH * 1.15), FontStyle.Regular, GraphicsUnit.Pixel)) {
                        var sf = StringFormat.GenericTypographic;
                        var sz = g.MeasureString("500", font, 120, sf);
                        int prefW = (int)Math.Ceiling(sz.Width);
                        int startX = Math.Max(14, (cw - (prefW + 2 + nw)) / 2);
                        g.DrawString("500", font, Brushes.Black, startX, dy - 3, sf);
                        g.DrawImage(cTmp, new Rectangle(startX + prefW + 2, dy, nw, nh), new Rectangle(cMinX, cMinY, gw, gh), GraphicsUnit.Pixel);
                    }
                }

                g.DrawImage(src, new Rectangle(sDx, sDy, sDw, sDh), new Rectangle(sSx, sSy, sSw, sSh), GraphicsUnit.Pixel);
            }

            // Threshold ONLY the SCORE region on dst (COMBO half is already pure black-on-white!) and compute pixelHash
            long hash = 1469598103934665603L;
            var bd = dst.LockBits(new Rectangle(0, 0, dst.Width, dst.Height), ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
            try {
                int bytes = Math.Abs(bd.Stride) * dst.Height;
                byte[] buf = PixelBuffer(bytes);
                Marshal.Copy(bd.Scan0, buf, 0, bytes);
                PrepareHudDigits(buf, bd.Stride, sDx, sDy, sDw, sDh);
                for (int y = 0; y < dst.Height; y += 3) {
                    int row = y * bd.Stride;
                    for (int x = 0; x < dst.Width; x += 3) {
                        int i = row + x * 4;
                        hash = (hash ^ (buf[i] >> 5)) * 1099511628211L;
                    }
                }
                Marshal.Copy(buf, 0, bd.Scan0, bytes);
            } finally {
                dst.UnlockBits(bd);
            }

            pixelHash = hash;
            comboInk = cInk;
            return dst;
        } finally {
            cTmp.Dispose();
        }
    }

    private static byte[] NormalizeHudGlyph(byte[] src, int sw, int sh, int x0, int y0, int gw, int gh) {
        var dst = new byte[24 * 36];
        for (int y = 0; y < 36; y++) {
            int sy = y0 + Math.Min(gh - 1, Math.Max(0, (int)Math.Floor((y + 0.5) * gh / 36.0)));
            for (int x = 0; x < 24; x++) {
                int sx = x0 + Math.Min(gw - 1, Math.Max(0, (int)Math.Floor((x + 0.5) * gw / 24.0)));
                dst[y * 24 + x] = src[sy * sw + sx];
            }
        }
        return dst;
    }

    private static byte[] RenderHudDigit(int digit) {
        using (var bmp = new Bitmap(80, 100, PixelFormat.Format32bppArgb)) {
            using (var g = Graphics.FromImage(bmp)) {
                g.Clear(Color.Black);
                g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.SingleBitPerPixelGridFit;
                using (var font = new Font("Segoe UI", 76f, FontStyle.Regular, GraphicsUnit.Pixel)) {
                    g.DrawString(digit.ToString(), font, Brushes.White, new PointF(2f, -12f), StringFormat.GenericTypographic);
                }
            }
            var raw = new byte[80 * 100];
            int minX = 80, minY = 100, maxX = -1, maxY = -1;
            var bd = bmp.LockBits(new Rectangle(0, 0, bmp.Width, bmp.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
            try {
                int bytes = Math.Abs(bd.Stride) * bmp.Height;
                var buf = new byte[bytes];
                Marshal.Copy(bd.Scan0, buf, 0, bytes);
                for (int y = 0; y < bmp.Height; y++) {
                    int row = y * bd.Stride;
                    for (int x = 0; x < bmp.Width; x++) {
                        int i = row + x * 4;
                        if (buf[i + 2] > 120) {
                            raw[y * 80 + x] = 1;
                            if (x < minX) minX = x; if (x > maxX) maxX = x;
                            if (y < minY) minY = y; if (y > maxY) maxY = y;
                        }
                    }
                }
            } finally { bmp.UnlockBits(bd); }
            if (maxX < minX || maxY < minY) return new byte[24 * 36];
            return NormalizeHudGlyph(raw, 80, 100, minX, minY, maxX - minX + 1, maxY - minY + 1);
        }
    }

    private static byte[][] _hudDigitTemplates;
    internal static byte[][] GetHudDigitTemplates() {
        if (_hudDigitTemplates != null) return _hudDigitTemplates;
        var result = new byte[10][];
        for (int d = 0; d < 10; d++) result[d] = RenderHudDigit(d);
        _hudDigitTemplates = result;
        return result;
    }

    private static double HudGlyphDistance(byte[] a, byte[] b) {
        int diff = 0;
        for (int i = 0; i < a.Length; i++) if (a[i] != b[i]) diff++;
        return diff / 864.0;
    }

    private static string ClassifyHudGlyphs(System.Collections.Generic.List<byte[]> glyphs, out double confidence) {
        confidence = 0;
        if (glyphs == null || glyphs.Count < 1 || glyphs.Count > 7) return "";
        var templates = GetHudDigitTemplates();
        var text = new System.Text.StringBuilder();
        double total = 0;
        foreach (var glyph in glyphs) {
            double best = 9;
            int digit = -1;
            for (int d = 0; d < 10; d++) {
                double dist = HudGlyphDistance(glyph, templates[d]);
                if (dist < best) { best = dist; digit = d; }
            }
            if (digit < 0) return "";
            total += best;
            text.Append(digit);
        }
        confidence = Math.Max(0, Math.Min(0.99, 1.0 - (total / glyphs.Count) * 1.55));
        return text.ToString();
    }

    private static bool ExtractHudGlyphs(Bitmap src, double rx, double ry, double rw, double rh, out System.Collections.Generic.List<byte[]> glyphs) {
        glyphs = new System.Collections.Generic.List<byte[]>();
        int sx = Math.Max(0, (int)Math.Round(src.Width * rx));
        int sy = Math.Max(0, (int)Math.Round(src.Height * ry));
        int sw = Math.Max(8, Math.Min(src.Width - sx, (int)Math.Round(src.Width * rw)));
        int sh = Math.Max(8, Math.Min(src.Height - sy, (int)Math.Round(src.Height * rh)));
        int dw = sw * 2, dh = sh * 2;
        using (var bmp = new Bitmap(dw, dh, PixelFormat.Format32bppArgb)) {
            using (var g = Graphics.FromImage(bmp)) {
                g.Clear(Color.White);
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.DrawImage(src, new Rectangle(0, 0, dw, dh), new Rectangle(sx, sy, sw, sh), GraphicsUnit.Pixel);
            }
            var ink = new byte[dw * dh];
            var col = new int[dw];
            var rows = new int[dh];
            var bd = bmp.LockBits(new Rectangle(0, 0, dw, dh), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
            try {
                int bytes = Math.Abs(bd.Stride) * dh;
                var buf = PixelBuffer(bytes);
                Marshal.Copy(bd.Scan0, buf, 0, bytes);
                PrepareHudDigits(buf, bd.Stride, 0, 0, dw, dh);
                for (int y = 0; y < dh; y++) {
                    int row = y * bd.Stride;
                    for (int x = 0; x < dw; x++) {
                        if (buf[row + x * 4] < 145) { ink[y * dw + x] = 1; col[x]++; rows[y]++; }
                    }
                }
            } finally { bmp.UnlockBits(bd); }
            int minY = dh, maxY = -1;
            for (int y = 0; y < dh; y++) if (rows[y] >= 2) { minY = Math.Min(minY, y); maxY = Math.Max(maxY, y); }
            if (maxY < minY) return false;
            int gapLimit = Math.Max(2, dh / 18);
            int minColInk = Math.Max(1, (int)Math.Round((maxY - minY + 1) * 0.055));
            int start = -1, gap = 0;
            for (int x = 0; x < dw; x++) {
                if (col[x] >= minColInk) { if (start < 0) start = x; gap = 0; }
                else if (start >= 0 && ++gap >= gapLimit) {
                    int end = x - gap;
                    if (end - start + 1 >= 2) glyphs.Add(NormalizeHudGlyph(ink, dw, dh, Math.Max(0, start - 1), minY, Math.Min(dw - 1, end + 1) - Math.Max(0, start - 1) + 1, maxY - minY + 1));
                    start = -1; gap = 0;
                }
            }
            if (start >= 0) {
                int end = dw - 1;
                if (end - start + 1 >= 2) glyphs.Add(NormalizeHudGlyph(ink, dw, dh, Math.Max(0, start - 1), minY, Math.Min(dw - 1, end + 1) - Math.Max(0, start - 1) + 1, maxY - minY + 1));
            }
            return glyphs.Count > 0;
        }
    }

    public static void ClassifyHudDigits(Bitmap src, out string scoreDigits, out double scoreConfidence, out string comboDigits, out double comboConfidence, out int scoreGroups, out int comboGroups) {
        scoreDigits = "";
        comboDigits = "";
        scoreConfidence = 0;
        comboConfidence = 0;
        scoreGroups = 0;
        comboGroups = 0;
        System.Collections.Generic.List<byte[]> scoreGlyphs;
        System.Collections.Generic.List<byte[]> comboGlyphs;
        ExtractHudGlyphs(src, 0.760, 0.016, 0.235, 0.082, out scoreGlyphs);
        ExtractHudGlyphs(src, 0.420, 0.016, 0.160, 0.066, out comboGlyphs);
        scoreGroups = scoreGlyphs.Count;
        comboGroups = comboGlyphs.Count;
        scoreDigits = scoreGroups == 7 ? ClassifyHudGlyphs(scoreGlyphs, out scoreConfidence) : "";
        comboDigits = comboGroups >= 1 && comboGroups <= 4 ? ClassifyHudGlyphs(comboGlyphs, out comboConfidence) : "";
        if (scoreDigits == "") scoreConfidence = 0;
        if (comboDigits == "") comboConfidence = 0;
    }

    public static Bitmap PrepareOcrCrop(Bitmap src, double rx, double ry, double rw, double rh, int scale, int lumaLo, int lumaHi, bool rejectColored = false, bool invert = true) {
        int sx = Math.Max(0, (int)Math.Round(src.Width * rx));
        int sy = Math.Max(0, (int)Math.Round(src.Height * ry));
        int sw = Math.Max(4, Math.Min(src.Width - sx, (int)Math.Round(src.Width * rw)));
        int sh = Math.Max(4, Math.Min(src.Height - sy, (int)Math.Round(src.Height * rh)));

        int dw = Math.Min(1600, sw * scale);
        int dh = Math.Min(600, sh * scale);
        int pad = 18;
        var outBmp = new Bitmap(dw + pad * 2, dh + pad * 2, PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(outBmp)) {
            g.Clear(Color.White);
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.DrawImage(src, new Rectangle(pad, pad, dw, dh), new Rectangle(sx, sy, sw, sh), GraphicsUnit.Pixel);
        }

        var rect = new Rectangle(pad, pad, dw, dh);
        var bd = outBmp.LockBits(rect, ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
        try {
            int bytes = Math.Abs(bd.Stride) * dh;
            byte[] buf = new byte[bytes];
            Marshal.Copy(bd.Scan0, buf, 0, bytes);
            int span = Math.Max(1, lumaHi - lumaLo);
            for (int y = 0; y < dh; y++) {
                int row = y * bd.Stride;
                for (int x = 0; x < dw; x++) {
                    int i = row + x * 4;
                    int b = buf[i], gr = buf[i + 1], r = buf[i + 2];
                    int luma = (r * 77 + gr * 150 + b * 29) >> 8;
                    int inv;
                    if (rejectColored) {
                        int sat = Math.Max(r, Math.Max(gr, b)) - Math.Min(r, Math.Min(gr, b));
                        if (sat > 62 && luma < 236) {
                            inv = 255;
                        } else {
                            inv = luma <= lumaLo ? 255 : (luma >= lumaHi ? 0 : (int)((lumaHi - luma) * 255 / span));
                        }
                    } else {
                        inv = luma <= lumaLo ? 255 : (luma >= lumaHi ? 0 : (int)((lumaHi - luma) * 255 / span));
                    }
                    int outVal = invert ? inv : (255 - inv);
                    buf[i] = buf[i + 1] = buf[i + 2] = (byte)outVal;
                    buf[i + 3] = 255;
                }
            }
            Marshal.Copy(buf, 0, bd.Scan0, bytes);
        } finally {
            outBmp.UnlockBits(bd);
        }
        return outBmp;
    }

    // Adaptive percentile contrast OCR crop for dim silver-gray text on dark semi-transparent Phigros Settlement cards!
    // Automatically stretches [bg + 16 .. fg - 8] -> [white 255 .. pure black 0] regardless of card brightness.
    public static Bitmap PrepareAutoOcrCrop(Bitmap src, double rx, double ry, double rw, double rh, int scale) {
        int sx = Math.Max(0, (int)Math.Round(src.Width * rx));
        int sy = Math.Max(0, (int)Math.Round(src.Height * ry));
        int sw = Math.Max(4, Math.Min(src.Width - sx, (int)Math.Round(src.Width * rw)));
        int sh = Math.Max(4, Math.Min(src.Height - sy, (int)Math.Round(src.Height * rh)));

        int dw = Math.Min(1600, sw * scale);
        int dh = Math.Min(600, sh * scale);
        int pad = 18;
        var outBmp = new Bitmap(dw + pad * 2, dh + pad * 2, PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(outBmp)) {
            g.Clear(Color.White);
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.DrawImage(src, new Rectangle(pad, pad, dw, dh), new Rectangle(sx, sy, sw, sh), GraphicsUnit.Pixel);
        }

        var rect = new Rectangle(pad, pad, dw, dh);
        var bd = outBmp.LockBits(rect, ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
        try {
            int bytes = Math.Abs(bd.Stride) * dh;
            byte[] buf = new byte[bytes];
            Marshal.Copy(bd.Scan0, buf, 0, bytes);

            int[] hist = new int[256];
            int total = 0;
            for (int y = 0; y < dh; y += 2) {
                int row = y * bd.Stride;
                for (int x = 0; x < dw; x += 2) {
                    int i = row + x * 4;
                    int luma = (buf[i + 2] * 77 + buf[i + 1] * 150 + buf[i] * 29) >> 8;
                    hist[luma]++;
                    total++;
                }
            }

            int bgLuma = 30, fgLuma = 160;
            int acc = 0;
            int targetBg = (int)(total * 0.40);
            int targetFg = (int)(total * 0.992);
            bool foundBg = false;
            for (int v = 0; v < 256; v++) {
                acc += hist[v];
                if (!foundBg && acc >= targetBg) { bgLuma = v; foundBg = true; }
                if (acc >= targetFg) { fgLuma = v; break; }
            }

            int lumaLo = Math.Min(180, bgLuma + 16);
            int lumaHi = Math.Max(lumaLo + 36, Math.Min(235, fgLuma - 6));
            int span = Math.Max(1, lumaHi - lumaLo);

            for (int y = 0; y < dh; y++) {
                int row = y * bd.Stride;
                for (int x = 0; x < dw; x++) {
                    int i = row + x * 4;
                    int luma = (buf[i + 2] * 77 + buf[i + 1] * 150 + buf[i] * 29) >> 8;
                    int inv = luma <= lumaLo ? 255 : (luma >= lumaHi ? 0 : (int)((lumaHi - luma) * 255 / span));
                    buf[i] = buf[i + 1] = buf[i + 2] = (byte)inv;
                    buf[i + 3] = 255;
                }
            }
            Marshal.Copy(buf, 0, bd.Scan0, bytes);
        } finally {
            outBmp.UnlockBits(bd);
        }
        return outBmp;
    }

    // Keep each fixed slot even if a single zero or a narrow 1 disappears.
    // Reject glyphs cut by the slot boundary instead of shifting other slots.
    private static string ReadResultColumn(byte[] ink, int[] colInk, int height, int column, out double confidence) {
        confidence = 0;
        int width = colInk.Length;
        int left = column * width / 4, right = (column + 1) * width / 4;
        int minInk = Math.Max(2, height / 32);
        var glyphs = new System.Collections.Generic.List<byte[]>();
        int x = left;
        while (x < right) {
            if (colInk[x] < minInk) { x++; continue; }
            int start = x, top = height, bottom = -1;
            while (x < right && colInk[x] >= minInk) {
                for (int y = 0; y < height; y++) {
                    if (ink[y * width + x] == 0) continue;
                    top = Math.Min(top, y);
                    bottom = Math.Max(bottom, y);
                }
                x++;
            }
            int gw = x - start, gh = bottom - top + 1;
            if (gh < height * 0.28 || gw < 2) continue;
            if (start == left || x == right || gw > gh || glyphs.Count == 4) return "";
            glyphs.Add(NormalizeHudGlyph(ink, width, height, start, top, gw, gh));
        }
        return ClassifyHudGlyphs(glyphs, out confidence);
    }

    public static Bitmap BuildSettlementPgmStrip(Bitmap src, out int groupCount, out string[] texts, out double[] confidence) {
        groupCount = 0;
        texts = new string[4];
        confidence = new double[4];
        int sx = Math.Max(0, (int)Math.Round(src.Width * 0.512));
        int sy = Math.Max(0, (int)Math.Round(src.Height * 0.672));
        int sw = Math.Max(16, Math.Min(src.Width - sx, (int)Math.Round(src.Width * 0.256)));
        int sh = Math.Max(8, Math.Min(src.Height - sy, (int)Math.Round(src.Height * 0.052)));

        int scale = src.Width >= 1000 ? 2 : 3;
        int dw = sw * scale;
        int dh = sh * scale;

        using (var tmp = new Bitmap(dw, dh, PixelFormat.Format32bppArgb)) {
            using (var g = Graphics.FromImage(tmp)) {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.DrawImage(src, new Rectangle(0, 0, dw, dh), new Rectangle(sx, sy, sw, sh), GraphicsUnit.Pixel);
            }

            var ink = new byte[dw * dh];
            int[] colInk = new int[dw];
            var bd = tmp.LockBits(new Rectangle(0, 0, dw, dh), ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
            try {
                int bytes = Math.Abs(bd.Stride) * dh;
                byte[] buf = new byte[bytes];
                Marshal.Copy(bd.Scan0, buf, 0, bytes);

                int[] hist = new int[256];
                int total = 0;
                for (int y = 0; y < dh; y++) {
                    int row = y * bd.Stride;
                    for (int x = 0; x < dw; x++) {
                        int i = row + x * 4;
                        int luma = (buf[i + 2] * 77 + buf[i + 1] * 150 + buf[i] * 29) >> 8;
                        hist[luma]++;
                        total++;
                    }
                }
                int bgLuma = 30, fgLuma = 150, acc = 0;
                int targetBg = (int)(total * 0.45);
                int targetFg = (int)(total * 0.992);
                bool gotBg = false;
                for (int v = 0; v < 256; v++) {
                    acc += hist[v];
                    if (!gotBg && acc >= targetBg) { bgLuma = v; gotBg = true; }
                    if (acc >= targetFg) { fgLuma = v; break; }
                }
                int lo = Math.Min(180, bgLuma + 18);
                int hi = Math.Max(lo + 36, Math.Min(235, fgLuma - 6));
                int span = Math.Max(1, hi - lo);

                for (int y = 0; y < dh; y++) {
                    int row = y * bd.Stride;
                    for (int x = 0; x < dw; x++) {
                        int i = row + x * 4;
                        int luma = (buf[i + 2] * 77 + buf[i + 1] * 150 + buf[i] * 29) >> 8;
                        int inv = luma <= lo ? 255 : (luma >= hi ? 0 : (int)((hi - luma) * 255 / span));
                        buf[i] = buf[i + 1] = buf[i + 2] = (byte)inv;
                        buf[i + 3] = 255;
                        if (inv < 140) {
                            ink[y * dw + x] = 1;
                            colInk[x]++;
                        }
                    }
                }
                Marshal.Copy(buf, 0, bd.Scan0, bytes);

                for (int i = 0; i < 4; i++) {
                    texts[i] = ReadResultColumn(ink, colInk, dh, i, out confidence[i]);
                }

                // Independent fallback for layouts with different column spacing.
                int minGap = Math.Max(12, (int)(dw * 0.032));
                var groups = new System.Collections.Generic.List<int[]>();
                bool inG = false;
                int gs = 0, gapRun = 0;
                for (int x = 0; x < dw; x++) {
                    if (colInk[x] >= 2) {
                        if (!inG) { inG = true; gs = x; }
                        gapRun = 0;
                    } else if (inG) {
                        gapRun++;
                        if (gapRun >= minGap) {
                            int ge = x - gapRun;
                            if (ge - gs >= 3) groups.Add(new int[] { gs, ge });
                            inG = false;
                        }
                    }
                }
                if (inG) {
                    int ge = dw - 1;
                    if (ge - gs >= 3) groups.Add(new int[] { gs, ge });
                }

                // Filter out noise blobs & compute vertical bounds per group
                var validGroups = new System.Collections.Generic.List<int[]>();
                for (int gi = 0; gi < groups.Count; gi++) {
                    int g0 = groups[gi][0], g1 = groups[gi][1];
                    int minY = dh, maxY = -1;
                    for (int y = 0; y < dh; y++) {
                        int row = y * bd.Stride;
                        int rCnt = 0;
                        for (int x = g0; x <= g1; x++) {
                            if (buf[row + x * 4] < 140) rCnt++;
                        }
                        if (rCnt >= 2) {
                            if (y < minY) minY = y;
                            if (y > maxY) maxY = y;
                        }
                    }
                    int gh = maxY - minY + 1;
                    if (gh >= Math.Max(6, (int)(dh * 0.28)) && maxY < dh) {
                        validGroups.Add(new int[] { g0, minY, g1 - g0 + 1, gh });
                    }
                }

                tmp.UnlockBits(bd);
                bd = null;

                groupCount = validGroups.Count;
                if (groupCount != 4) return null;

                int targetH = 26;
                var outBmp = new Bitmap(780, 68, PixelFormat.Format32bppArgb);
                using (var go = Graphics.FromImage(outBmp)) {
                    go.Clear(Color.White);
                    go.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    go.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAlias;
                    using (var font = new Font("Segoe UI", (float)(targetH * 1.15), FontStyle.Regular, GraphicsUnit.Pixel)) {
                        var sf = StringFormat.GenericTypographic;
                        var sz = go.MeasureString("500", font, 120, sf);
                        int prefW = (int)Math.Ceiling(sz.Width);
                        int curX = 18;
                        for (int i = 0; i < validGroups.Count; i++) {
                            int g0 = validGroups[i][0], minY = validGroups[i][1], gw = validGroups[i][2], gh = validGroups[i][3];
                            double scaleY = (double)targetH / gh;
                            int nw = Math.Min(110, Math.Max(4, (int)Math.Round(gw * scaleY)));
                            int dy = (68 - targetH) / 2;
                            if (curX + prefW + nw + 12 >= 780) break;
                            go.DrawString("500", font, Brushes.Black, curX, dy - 3, sf);
                            curX += prefW + 2;
                            go.DrawImage(tmp, new Rectangle(curX, dy, nw, targetH), new Rectangle(g0, minY, gw, gh), GraphicsUnit.Pixel);
                            curX += nw + 36;
                        }
                    }
                }
                return outBmp;
            } finally {
                if (bd != null) tmp.UnlockBits(bd);
            }
        }
    }

    public class VisualHash {
        public string dhash;
        public int[] rgb;
        public double contrast;
    }

    // Blazing-fast (<0.5ms) 64-bit dHash (9x8) + 4x4 RGB visual fingerprint on a normalized ROI
    public static VisualHash ComputeVisualHash(Bitmap src, double rx, double ry, double rw, double rh) {
        int sx = Math.Max(0, (int)Math.Round(src.Width * rx));
        int sy = Math.Max(0, (int)Math.Round(src.Height * ry));
        int sw = Math.Max(8, Math.Min(src.Width - sx, (int)Math.Round(src.Width * rw)));
        int sh = Math.Max(8, Math.Min(src.Height - sy, (int)Math.Round(src.Height * rh)));

        // 1. 9x8 grayscale for 64-bit dHash
        ulong bits = 0UL;
        using (var small = new Bitmap(9, 8, PixelFormat.Format32bppArgb)) {
            using (var g = Graphics.FromImage(small)) {
                g.InterpolationMode = InterpolationMode.HighQualityBilinear;
                g.DrawImage(src, new Rectangle(0, 0, 9, 8), new Rectangle(sx, sy, sw, sh), GraphicsUnit.Pixel);
            }
            int[,] lum = new int[8, 9];
            for (int y = 0; y < 8; y++) {
                for (int x = 0; x < 9; x++) {
                    var c = small.GetPixel(x, y);
                    lum[y, x] = (c.R * 77 + c.G * 150 + c.B * 29) >> 8;
                }
            }
            int bitIdx = 0;
            for (int y = 0; y < 8; y++) {
                for (int x = 0; x < 8; x++) {
                    if (lum[y, x] > lum[y, x + 1]) bits |= (1UL << (63 - bitIdx));
                    bitIdx++;
                }
            }
        }

        // 2. 4x4 RGB grid + luma std-dev contrast check
        int[] rgb = new int[48];
        double sumL = 0, sumL2 = 0;
        using (var grid = new Bitmap(4, 4, PixelFormat.Format32bppArgb)) {
            using (var g = Graphics.FromImage(grid)) {
                g.InterpolationMode = InterpolationMode.HighQualityBilinear;
                g.DrawImage(src, new Rectangle(0, 0, 4, 4), new Rectangle(sx, sy, sw, sh), GraphicsUnit.Pixel);
            }
            int idx = 0;
            for (int y = 0; y < 4; y++) {
                for (int x = 0; x < 4; x++) {
                    var c = grid.GetPixel(x, y);
                    rgb[idx++] = c.R;
                    rgb[idx++] = c.G;
                    rgb[idx++] = c.B;
                    double l = (c.R * 77 + c.G * 150 + c.B * 29) / 256.0;
                    sumL += l;
                    sumL2 += l * l;
                }
            }
        }
        double meanL = sumL / 16.0;
        double stdL = Math.Sqrt(Math.Max(0, (sumL2 / 16.0) - meanL * meanL));

        return new VisualHash {
            dhash = bits.ToString("x16"),
            rgb = rgb,
            contrast = Math.Round(stdL, 2)
        };
    }

    public static VisualHash HashImageFile(string path, bool isOfficial) {
        using (var bmp = new Bitmap(path)) {
            // Official unpacked Phigros jackets (~1.9:1) align with Settlement Left / Song Select Right parallelogram crop
            if (isOfficial && bmp.Width > bmp.Height * 1.35) {
                return ComputeVisualHash(bmp, 0.19, 0.03, 0.63, 0.84);
            }
            return ComputeVisualHash(bmp, 0.0, 0.0, 1.0, 1.0);
        }
    }

    private static ImageCodecInfo GetJpegEncoder() {
        foreach (var c in ImageCodecInfo.GetImageEncoders()) {
            if (c.MimeType == "image/jpeg") return c;
        }
        return null;
    }

    // Crop in-game jacket (Settlement Left or Song Select Right) to crisp JPEG base64 for permanent offline cache
    public static string CropJacketBase64(Bitmap src, double rx, double ry, double rw, double rh, int maxDim) {
        int sx = Math.Max(0, (int)Math.Round(src.Width * rx));
        int sy = Math.Max(0, (int)Math.Round(src.Height * ry));
        int sw = Math.Max(16, Math.Min(src.Width - sx, (int)Math.Round(src.Width * rw)));
        int sh = Math.Max(16, Math.Min(src.Height - sy, (int)Math.Round(src.Height * rh)));

        double scale = Math.Min(1.0, (double)maxDim / Math.Max(sw, sh));
        int dw = Math.Max(64, (int)Math.Round(sw * scale));
        int dh = Math.Max(64, (int)Math.Round(sh * scale));

        using (var outBmp = new Bitmap(dw, dh, PixelFormat.Format24bppRgb)) {
            using (var g = Graphics.FromImage(outBmp)) {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.DrawImage(src, new Rectangle(0, 0, dw, dh), new Rectangle(sx, sy, sw, sh), GraphicsUnit.Pixel);
            }
            using (var ms = new MemoryStream()) {
                var enc = GetJpegEncoder();
                if (enc != null) {
                    var ep = new EncoderParameters(1);
                    ep.Param[0] = new EncoderParameter(Encoder.Quality, 90L);
                    outBmp.Save(ms, enc, ep);
                } else {
                    outBmp.Save(ms, ImageFormat.Jpeg);
                }
                return Convert.ToBase64String(ms.ToArray());
            }
        }
    }

    public class ProbeResult {
        public double progressRatio;
        public bool hasProgressBar;
        public string lineColor;
        public int goldPx;
        public int cyanPx;
        public int whitePx;
        public List<int[]> badMarks;
        public List<int[]> fadeMarks;
        public List<int[]> holdMarks;
        public List<int[]> dragMarks;
        public List<int[]> noteMarks;
        public int fieldHeight;
    }

    // A fading Tap/Flick still has a light rim on both sides. Check across
    // the narrow axis of the note to exclude ordinary UI and hit particles.
    private static bool HasFadedRim(byte[] buf, int i, int step, int rim, int outside) {
        int a = buf[i - rim * step], b = buf[i + rim * step];
        int min = buf[i] + 28;
        return a >= min && b >= min && a <= 218 && b <= 218 &&
            a >= buf[i - outside * step] + 27 && b >= buf[i + outside * step] + 27;
    }

    private static int Redness(byte[] buf, int i) {
        return buf[i + 2] - buf[i + 1];
    }

    // A missed Hold dims along its entire length. Its head keeps a blue
    // gradient, but both rails turn grey. An active Hold has white rails.
    private static bool DimHoldBody(byte[] buf, int i) {
        int b = buf[i], g = buf[i + 1], r = buf[i + 2];
        return b >= 105 && b <= 178 && r >= 70 && r <= 142 &&
            g - r >= 16 && g - r <= 40 && b - g >= 3 && b - g <= 16;
    }

    private static bool DimRail(byte[] buf, int i, int step, int radius, int margin) {
        int outside = buf[i + (radius + margin + 2) * step + 1];
        if (outside > buf[i + 1] - 22 || !DimHoldBody(buf, i + radius * 2 / 3 * step)) return false;
        int peak = 0;
        for (int j = radius - margin; j <= radius + margin; j++) {
            peak = Math.Max(peak, buf[i + j * step + 1]);
        }
        return peak >= 105 && peak <= 200 && peak >= outside + 35;
    }

    private static bool HasDimRails(byte[] buf, int i, int step, int radius, int margin) {
        return DimRail(buf, i, step, radius, margin) && DimRail(buf, i, -step, radius, margin);
    }

    // The narrow yellow band fades after a missed Drag. Reject the
    // anti-aliased edges of bright, approaching notes and judgement lines.
    private static bool DimDrag(byte[] buf, int i, int step, int rim, int outside) {
        int r = buf[i + 2];
        return buf[i + 2 - outside * step] <= r - 38 && buf[i + 2 + outside * step] <= r - 38 &&
            buf[i + 2 - rim * step] < 215 && buf[i + 2 + rim * step] < 215;
    }

    // Over a dark red background the translucent bar raises brightness
    // on both sides of its narrow axis more than it raises red contrast.
    private static bool IsDimBadBar(byte[] buf, int i, int offset, int redness) {
        int a = i - offset, b = i + offset;
        return redness - Math.Max(Redness(buf, a), Redness(buf, b)) >= 12 &&
            buf[i + 1] - Math.Max(buf[a + 1], buf[b + 1]) >= 24 &&
            buf[i] - Math.Max(buf[a], buf[b]) >= 24;
    }

    // Reuse the scratch arrays across captures on the worker thread.
    [ThreadStatic] private static byte[] markMask;
    [ThreadStatic] private static int[] markQueue;

    // Live note cores, distinct from the dim judgement effects (1..4).
    private const byte Tap = 5, Flick = 6, Drag = 7, Hold = 8;

    // Keep only the leading edge of a Hold. The body can be hundreds of
    // pixels long and its centre moves as the player holds down the note.
    private static bool HoldEdge(byte[] buf, int i, int step) {
        int behind = i - step * 7;
        return buf[i + step * 2] < 188 && buf[i + step * 3] < 188 && buf[i + step * 4] < 188 &&
            buf[behind] >= 205 && buf[behind + 1] - buf[behind + 2] >= 32 && buf[behind + 2] >= 120;
    }

    // Fit the major axis to the colour component even on rotating lines.
    // Send only the centre, axial angle, span and core strength in 640 units.
    private static void MeasureNote(byte[] buf, int stride, int w, int kind, int count,
                                    double scale, ProbeResult res) {
        double sx = 0, sy = 0, xx = 0, yy = 0, xy = 0;
        int peak = 0;
        for (int j = 0; j < count; j++) {
            int p = markQueue[j], x = p % w, y = p / w, i = y * stride + x * 4;
            sx += x; sy += y;
            xx += x * x; yy += y * y; xy += x * y;
            int strength = kind == Drag ? buf[i + 2] - buf[i] : buf[i + (kind == Flick ? 2 : 0)];
            peak = Math.Max(peak, strength);
        }
        xx -= sx * sx / count;
        yy -= sy * sy / count;
        xy -= sx * sy / count;
        double angle = 0.5 * Math.Atan2(2 * xy, xx - yy);
        double cos = Math.Cos(angle), sin = Math.Sin(angle);
        double length = Math.Sqrt(12 * (xx * cos * cos + 2 * xy * cos * sin + yy * sin * sin) / count) / scale;
        double width = Math.Sqrt(12 * (xx * sin * sin - 2 * xy * cos * sin + yy * cos * cos) / count) / scale;
        if (width > 5 || length > 81 || length < (kind == Flick ? 15 : 24)) return;
        if (kind == Drag && peak < 106) return;
        res.noteMarks.Add(new int[] { kind, (int)Math.Round(sx / count / scale), (int)Math.Round(sy / count / scale),
            (int)Math.Round(angle * 180 / Math.PI), (int)Math.Round(length), peak });
    }

    private static void FindJudgementMarks(byte[] buf, int stride, int w, int h, ProbeResult res) {
        res.badMarks = new List<int[]>();
        res.fadeMarks = new List<int[]>();
        res.holdMarks = new List<int[]>();
        res.dragMarks = new List<int[]>();
        res.noteMarks = new List<int[]>();
        res.fieldHeight = (int)Math.Round(h * 640.0 / w);
        int size = w * h;
        if (markMask == null || markMask.Length < size) {
            markMask = new byte[size];
            markQueue = new int[size];
        }
        byte[] mask = markMask;
        int[] queue = markQueue;
        double scale = w / 640.0;
        int rim = Math.Max(1, (int)Math.Round(3 * scale));
        int outside = Math.Max(rim + 1, (int)Math.Round(7 * scale));
        int gap = Math.Max(outside + 1, (int)Math.Round(9 * scale));
        int radius = Math.Max(2, (int)Math.Round(38 * scale));
        int margin = Math.Max(1, (int)Math.Round(4 * scale));
        int reach = radius + margin + 2;
        int dy = gap * stride, dx = gap * 4;
        for (int y = gap + 1; y < h - gap; y++) {
            for (int x = gap + 1; x < w - gap; x++) {
                int i = y * stride + x * 4;
                int r = buf[i + 2], g = buf[i + 1], b = buf[i];
                if (b >= 220 && r < 116 && g > r + 83 && b - g >= 23) {
                    mask[y * w + x] = Tap;
                    continue;
                }
                if (r >= 216 && r - g >= 99 && b - g >= 13 && b - g < 66) {
                    mask[y * w + x] = Flick;
                    continue;
                }
                if (r >= 219 && r - b >= 84 && Math.Abs(r - g) <= 16) {
                    mask[y * w + x] = Drag;
                    continue;
                }
                if (gap >= 7 && b >= 232 && r >= 128 && g - r >= 52 && b - g >= 11 &&
                    (HoldEdge(buf, i, stride) || HoldEdge(buf, i, -stride) || HoldEdge(buf, i, 4) || HoldEdge(buf, i, -4))) {
                    mask[y * w + x] = Hold;
                    continue;
                }
                int color = 0;
                if (b > 108 && b < 218 && g > r + 42 && b >= g + 5 && b - g < 50 && r <= 90) color = 2;
                if (r > 110 && r < 203 && r > g + 50 && b >= g + 12 && b - g < 60 && g <= 96) color = 1;
                if (color != 0 && (HasFadedRim(buf, i + color, stride, rim, outside) ||
                    HasFadedRim(buf, i + color, 4, rim, outside))) {
                    mask[y * w + x] = (byte)color;
                } else if (r >= 96 && r <= 218 && r - b >= 26 && Math.Abs(r - g) <= 14 &&
                           (DimDrag(buf, i, stride, rim, outside) || DimDrag(buf, i, 4, rim, outside))) {
                    mask[y * w + x] = 3;
                } else if (g >= r + 16 && DimHoldBody(buf, i)) {
                    mask[y * w + x] = 4;
                } else if (r >= 48 && r <= 172 && r - g >= 16 && r - b >= 8 && b - g <= 35) {
                    // The dark red Bad bar is translucent. Measure contrast
                    // against its local background along both axes.
                    int diff = r - g - Math.Min(Math.Max(Redness(buf, i - dy), Redness(buf, i + dy)),
                                                Math.Max(Redness(buf, i - dx), Redness(buf, i + dx)));
                    if (diff >= 24) mask[y * w + x] = (byte)Math.Min(255, diff);
                    else if (diff >= 12 && r - g >= 30 && r - b >= 24 &&
                             (IsDimBadBar(buf, i, dy, r - g) || IsDimBadBar(buf, i, dx, r - g))) {
                        mask[y * w + x] = 24;
                    }
                }
            }
        }

        // Group adjacent pixels. The unmarked margin keeps neighbours in bounds.
        int[] offsets = { -w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1 };
        for (int index = 0; index < size; index++) {
            int kind = mask[index];
            if (kind == 0) continue;
            bool bad = kind >= 24;
            int left = w, right = 0, top = h, bottom = 0, sum = kind, count = 1;
            int yellow = 0;
            queue[0] = index;
            mask[index] = 0;
            for (int j = 0; j < count; j++) {
                int p = queue[j], x = p % w, y = p / w;
                if (kind == 3) yellow += buf[y * stride + x * 4 + 2] - buf[y * stride + x * 4];
                left = Math.Min(left, x);
                right = Math.Max(right, x);
                top = Math.Min(top, y);
                bottom = Math.Max(bottom, y);
                foreach (int delta in offsets) {
                    int k = p + delta;
                    if (bad ? mask[k] < 24 : mask[k] != kind) continue;
                    queue[count++] = k;
                    sum += mask[k];
                    mask[k] = 0;
                }
            }
            double span = Math.Max(right - left + 1, bottom - top + 1) / scale;
            double area = count / (scale * scale);
            if (kind >= Tap && !bad) {
                if (area >= 24 && area <= 400 && span >= 11 && span <= 86)
                    MeasureNote(buf, stride, w, kind, count, scale, res);
                continue;
            }
            int cx = (int)((left + right) / (2 * scale)), cy = (int)((top + bottom) / (2 * scale));
            if (kind == 4) {
                if (area < 240) continue;
                int x = (left + right) / 2, y = (top + bottom) / 2;
                bool vertical = x >= reach && x < w - reach && Math.Abs(right - left - 2 * radius) <= 14 * scale;
                bool horizontal = y >= reach && y < h - reach && Math.Abs(bottom - top - 2 * radius) <= 14 * scale;
                for (int sample = 1; sample <= 5; sample++) {
                    int row = top + (bottom - top) * sample / 6;
                    int col = left + (right - left) * sample / 6;
                    bool upright = vertical && HasDimRails(buf, row * stride + x * 4, 4, radius, margin);
                    if (upright || (horizontal && HasDimRails(buf, y * stride + col * 4, stride, radius, margin))) {
                        // The dim body may be split into many fragments by
                        // other notes. Track its lane, not its moving centre.
                        res.holdMarks.Add(new int[] { cx, cy, upright ? 1 : 2 });
                        break;
                    }
                }
                continue;
            }
            if (kind == 3) {
                if (span >= 40 && span <= 74 && area >= 65 && area <= 350) {
                    // Compare motion across the short axis, so that pieces
                    // moving along a long gold line cannot mimic a Drag.
                    res.dragMarks.Add(new int[] { cx, cy, yellow / count, right - left >= bottom - top ? 1 : 2 });
                }
                continue;
            }
            if (span > 100) continue;
            if (bad && span >= 32 && area >= 195 && area <= 800 && sum / count <= 70) {
                res.badMarks.Add(new int[] { cx, cy });
            } else if (!bad && span >= 20 && area >= 32 && area <= 300) {
                res.fadeMarks.Add(new int[] { cx, cy });
            }
        }
    }

    public static ProbeResult ProbeGameplayCues(Bitmap src, bool scanLineColor, bool scanJudges) {
        var res = new ProbeResult { progressRatio = -1, hasProgressBar = false, lineColor = "none", goldPx = 0, cyanPx = 0, whitePx = 0 };
        int w = src.Width, h = src.Height;
        int lockH = scanLineColor || scanJudges ? h : Math.Min(12, h);
        var bd = src.LockBits(new Rectangle(0, 0, w, lockH), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        try {
            int stride = bd.Stride;
            int bytes = Math.Abs(stride) * lockH;
            byte[] buf = PixelBuffer(bytes);
            Marshal.Copy(bd.Scan0, buf, 0, bytes);
            if (scanJudges) FindJudgementMarks(buf, stride, w, h, res);

            // 1. Top progress bar scan (skip left & right rounded tablet corners: 2.8%..97.2%)
            int startX = Math.Max(14, (int)(w * 0.028));
            int endX = Math.Min(w - 14, w - startX);
            if (lockH >= 9 && endX > startX + 20) {
                int runStart = -1;
                int runEnd = -1;
                int filledCount = 0;
                int brightBgCols = 0;
                int misses = 0;
                int bgRow1 = Math.Min(lockH - 1, 6);
                int bgRow2 = Math.Min(lockH - 1, 8);

                for (int x = startX; x < endX; x++) {
                    int bestBarLuma = 0;
                    bool barNeutral = false;
                    for (int y = 1; y <= 3 && y < lockH; y++) {
                        int i = y * stride + x * 4;
                        int b = buf[i], gr = buf[i + 1], r = buf[i + 2];
                        int maxC = Math.Max(r, Math.Max(gr, b));
                        int minC = Math.Min(r, Math.Min(gr, b));
                        if ((maxC - minC) <= 42) {
                            int l = (r * 77 + gr * 150 + b * 29) >> 8;
                            if (l > bestBarLuma) { bestBarLuma = l; barNeutral = true; }
                        }
                    }

                    int i1 = bgRow1 * stride + x * 4;
                    int i2 = bgRow2 * stride + x * 4;
                    int bg1 = (buf[i1 + 2] * 77 + buf[i1 + 1] * 150 + buf[i1] * 29) >> 8;
                    int bg2 = (buf[i2 + 2] * 77 + buf[i2 + 1] * 150 + buf[i2] * 29) >> 8;
                    int bgLuma = Math.Min(bg1, bg2);

                    bool isBar = barNeutral && bgLuma < 205 && (
                        (bestBarLuma >= 114 && (bestBarLuma - bgLuma) >= 22) ||
                        (bestBarLuma >= 138 && bestBarLuma <= 212 && (bestBarLuma - bgLuma) >= 14)
                    );

                    if (isBar) {
                        if (runStart < 0) runStart = x;
                        filledCount++;
                        if (bgLuma >= 182) brightBgCols++;
                        runEnd = x;
                        misses = 0;
                    } else {
                        if (filledCount == 0) {
                            // Bar MUST begin near the left edge (within first 5% after corner skip)
                            if (x > startX + (int)(w * 0.05)) break;
                        } else {
                            misses++;
                            // Strict gap break (6px) so bar never leaps onto a white judgment line / hold note further right!
                            if (misses >= 6) break;
                        }
                    }
                }

                if (filledCount >= 8 && runStart >= 0 && runEnd > runStart) {
                    int span = runEnd - runStart + 1;
                    double fillDensity = (double)filledCount / span;
                    double brightBgRatio = (double)brightBgCols / Math.Max(1, filledCount);
                    double ratio = Math.Round(Math.Min(0.995, (double)runEnd / (double)w), 4);

                    // Reject fragmented detections, full-width white flashes, or top-sweeping bright lines!
                    bool looksLikeFlash = (brightBgRatio > 0.35) || (ratio >= 0.965 && fillDensity < 0.94);
                    if (fillDensity >= 0.84 && !looksLikeFlash) {
                        res.hasProgressBar = true;
                        res.progressRatio = ratio;
                    }
                }
            }

            // 2. All-angle thin judgment line color probe
            if (scanLineColor && lockH >= 120) {
                int yStart = (int)(h * 0.14);
                int yEnd = Math.Min(lockH - 6, (int)(h * 0.86));
                int xStart = Math.Max(6, (int)(w * 0.08));
                int xEnd = Math.Min(w - 6, (int)(w * 0.92));

                int gPx = 0, cPx = 0, wPx = 0;
                // A one-pixel line can fall between every row or column of
                // a fixed 3x3 grid. Stagger the samples across all nine
                // column offsets at the same average sampling density.
                for (int y = yStart; y <= yEnd; y++) {
                    int row = y * stride;
                    int rowUp = (y - 4) * stride;
                    int rowDn = (y + 4) * stride;
                    for (int x = xStart + (4 * y) % 9; x < xEnd; x += 9) {
                        int i = row + x * 4;
                        int b = buf[i], gr = buf[i + 1], r = buf[i + 2];
                        int luma = (r * 77 + gr * 150 + b * 29) >> 8;
                        if (luma < 205) continue;

                        // Strict Phigros judgment-line RGB ranges (excludes saturated blue Tap/Hold notes where R < 110!)
                        bool isGold = (r >= 235 && gr >= 232 && b >= 135 && b <= 205 && (r - b) >= 35 && Math.Abs(r - gr) <= 18);
                        bool isCyan = (b >= 235 && gr >= 218 && r >= 122 && r <= 198 && (b - r) >= 44 && (b - gr) <= 38);
                        bool isWhite = (r >= 240 && gr >= 240 && b >= 240 && Math.Abs(r - b) <= 10);
                        if (!isGold && !isCyan && !isWhite) continue;

                        int iU = rowUp + x * 4, iD = rowDn + x * 4;
                        int iL = row + (x - 4) * 4, iR = row + (x + 4) * 4;
                        int lU = (buf[iU + 2] * 77 + buf[iU + 1] * 150 + buf[iU] * 29) >> 8;
                        int lD = (buf[iD + 2] * 77 + buf[iD + 1] * 150 + buf[iD] * 29) >> 8;
                        int lL = (buf[iL + 2] * 77 + buf[iL + 1] * 150 + buf[iL] * 29) >> 8;
                        int lR = (buf[iR + 2] * 77 + buf[iR + 1] * 150 + buf[iR] * 29) >> 8;
                        bool thinH = (luma - lU >= 40) && (luma - lD >= 40);
                        bool thinV = (luma - lL >= 40) && (luma - lR >= 40);
                        if (!thinH && !thinV) continue;

                        if (isGold) gPx++;
                        else if (isCyan) cPx++;
                        else if (isWhite) wPx++;
                    }
                }
                res.goldPx = gPx;
                res.cyanPx = cPx;
                res.whitePx = wPx;
                if (gPx >= 24 && gPx >= cPx * 2) res.lineColor = "gold";
                else if (cPx >= 24 && cPx >= gPx * 2) res.lineColor = "cyan";
                else if (wPx >= 45 && gPx < 15 && cPx < 15) res.lineColor = "white";
            }
        } finally {
            src.UnlockBits(bd);
        }
        return res;
    }

    public static void SaveDebugOverlay(Bitmap src, string outPath) {
        using (var copy = new Bitmap(src))
        using (var g = Graphics.FromImage(copy)) {
            int w = copy.Width, h = copy.Height;
            Action<double, double, double, double, Color, string, bool> drawRoi = (rx, ry, rw, rh, col, label, labelBelow) => {
                var rect = new Rectangle((int)(w * rx), (int)(h * ry), (int)(w * rw), (int)(h * rh));
                using (var pen = new Pen(col, 2.0f)) { g.DrawRectangle(pen, rect); }
                int ly = labelBelow ? (rect.Y + rect.Height + 2) : Math.Max(8, rect.Y - 17);
                using (var br = new SolidBrush(Color.FromArgb(185, 0, 0, 0)))
                using (var f = new Font("Arial", 9.0f, FontStyle.Bold))
                using (var fg = new SolidBrush(col)) {
                    g.FillRectangle(br, rect.X, ly, 102, 15);
                    g.DrawString(label, f, fg, rect.X + 3, ly);
                }
            };
            drawRoi(0.760, 0.016, 0.235, 0.082, Color.Orange, "SCORE", true);
            drawRoi(0.420, 0.016, 0.160, 0.066, Color.Cyan, "COMBO", true);
            drawRoi(0.012, 0.885, 0.56, 0.110, Color.LimeGreen, "TITLE", false);
            drawRoi(0.72, 0.885, 0.27, 0.110, Color.Yellow, "LEVEL", false);
            drawRoi(0.50, 0.22, 0.46, 0.28, Color.Magenta, "RESULT-TOP", false);
            drawRoi(0.49, 0.50, 0.45, 0.30, Color.HotPink, "RESULT-PGM", false);
            using (var pen = new Pen(Color.HotPink, 1.0f)) {
                for (int i = 0; i < 4; i++) {
                    g.DrawRectangle(pen, (float)(w * (0.512 + i * 0.064)), h * 0.672f, w * 0.064f, h * 0.052f);
                }
            }
            drawRoi(0.155, 0.250, 0.325, 0.435, Color.DeepSkyBlue, "RES-JACKET", false);
            copy.Save(outPath, ImageFormat.Png);
        }
    }
}
