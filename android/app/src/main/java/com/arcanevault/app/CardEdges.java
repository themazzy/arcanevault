package com.arcanevault.app;

/** Detector for an upright card in the live preview. All coordinates are
 * relative to the visible, rotated crop, never the sensor's padded buffer. */
final class CardEdges {
    static final class Result {
        final float[] corners;
        final int[] thumb = new int[80];
        int support, clipped, quality;
        Result(float[] corners) { this.corners = corners; }
    }

    private static final int ROWS = 21;
    private static final class Line {
        float intercept, slope, score, support;
    }

    private final int w, h;
    private final int[] pixels;
    private final float[] votes;
    private float[] previous;

    CardEdges(int width, int height) {
        w = width;
        h = height;
        pixels = new int[w * h];
        votes = new float[ROWS * Math.max(w, h)];
    }

    int[] luminance() { return pixels; }

    // One bounded vote per scanline keeps a bright reflection crossing
    // a few rows from outweighing a longer, lower contrast border.
    private Line side(boolean vertical, int sign, int cx, int cy, int span) {
        int center = vertical ? cx : cy;
        int stride = vertical ? 1 : w;
        int limit = vertical ? w : h;
        int radius = Math.round(span * (vertical ? .43f : .31f));
        int extent = vertical ? span : Math.round(span * 1.4f);
        int step = -sign * stride;
        java.util.Arrays.fill(votes, 0);
        for (int i = 0; i < ROWS; i++) {
            int row = (vertical ? cy : cx) + Math.round((i - 10) * radius / 10f);
            if (row < 0 || row >= (vertical ? h : w)) continue;
            int base = vertical ? row * w : row;
            for (int v = 5; v < limit - 5; v++) {
                int p = base + v * stride;
                int outside = pixels[p - 2 * step], inside = pixels[p + 2 * step];
                if (inside >= 240 || (outside >= 245 && pixels[p - 5 * step] < 235)) continue;
                int contrast = outside - inside;
                // On dark mats the outer step may be only a few levels.
                // Require a quiet dark band followed by a lighter inner
                // frame, so ordinary background noise gets no extra vote.
                if (outside < 50 && inside < 60) {
                    contrast = Math.abs(contrast);
                    int inner = pixels[p + 4 * step];
                    int far = v - 10 * sign;
                    int outerMean = (outside + pixels[p - 3*step] + pixels[p - 4*step]) / 3;
                    if (Math.abs(outerMean - inside) >= 2 && Math.abs(inner - inside) < 7 &&
                        far >= 0 && far < limit && Math.max(pixels[p + 7*step],
                            Math.max(pixels[p + 8*step], pixels[p + 10*step])) - inside > 30) {
                        votes[i * limit + v] = .94f;
                        continue;
                    }
                }
                if (contrast < 5) continue;
                float rim = inside < 85 ? 1f : .68f;
                votes[i * limit + v] = rim * Math.min(1f, (contrast - 4) / 12f);
            }
        }
        Line best = new Line();
        for (int d = extent / 5; d <= extent * .76f; d++) {
            int at = center + sign * d;
            if (at < 4 || at >= limit - 4) break;
            for (int tilt = -18; tilt <= 18; tilt++) {
                float slope = tilt / 50f;
                float total = 0;
                for (int i = 0; i < ROWS; i++) {
                    int v = at + Math.round((i - 10) * radius * slope / 10f);
                    if (v >= 0 && v < limit) total += votes[i * limit + v];
                }
                float support = total / ROWS;
                float score = support + .33f * d / extent;
                if (support >= .57f && score > best.score) {
                    best.intercept = sign * d;
                    best.slope = slope;
                    best.support = support;
                    best.score = score;
                }
            }
        }
        return best.score == 0 ? null : best;
    }

    private static void cross(float[] q, int i, Line a, Line b, int cx, int cy) {
        float x = (a.intercept + a.slope * b.intercept) / (1 - a.slope * b.slope);
        q[i] = cx + x;
        q[i + 1] = cy + b.intercept + b.slope * x;
    }

    private static double distance(float[] q, int a, int b) {
        return Math.hypot(q[a] - q[b], q[a + 1] - q[b + 1]);
    }

    private Result fit(int cx, int cy, int span) {
        Line left = side(true, -1, cx, cy, span), right = side(true, 1, cx, cy, span);
        if (left == null || right == null || Math.abs(left.slope - right.slope) > .26f) return null;
        int width = Math.round(right.intercept - left.intercept);
        if (width < Math.min(w, h / 1.4) * .32) return null;
        int midX = cx + Math.round((left.intercept + right.intercept) / 2);
        Line top = side(false, -1, midX, cy, width), bottom = side(false, 1, midX, cy, width);
        if (top == null || bottom == null || Math.abs(top.slope - bottom.slope) > .26f ||
            Math.abs(left.slope + right.slope + top.slope + bottom.slope) > .46f) return null;
        top.intercept += top.slope * (cx - midX);
        bottom.intercept += bottom.slope * (cx - midX);
        float[] q = new float[8];
        cross(q, 0, left, top, cx, cy);
        cross(q, 2, right, top, cx, cy);
        cross(q, 4, right, bottom, cx, cy);
        cross(q, 6, left, bottom, cx, cy);
        for (int i = 0; i < 8; i += 2) {
            if (q[i] < 0 || q[i + 1] < 0 || q[i] >= w || q[i + 1] >= h) return null;
        }
        double ratio = (distance(q, 0, 2) + distance(q, 4, 6)) /
                       (distance(q, 0, 6) + distance(q, 2, 4));
        if (ratio < .62 || ratio > .81) return null;
        Result r = new Result(q);
        r.support = Math.round(100 * Math.min(Math.min(left.support, right.support),
                                             Math.min(top.support, bottom.support)));
        int edge = 0, glare = 0;
        for (int i = 0; i < r.thumb.length; i++) {
            float u = .1f + (i % 10) * .085f, v = .15f + (i / 10) * .045f;
            int x = (int) ((1-v)*((1-u)*q[0]+u*q[2]) + v*((1-u)*q[6]+u*q[4]));
            int y = (int) ((1-v)*((1-u)*q[1]+u*q[3]) + v*((1-u)*q[7]+u*q[5]));
            int pos = Math.min(h-2, y) * w + Math.min(w-2, x);
            int k = r.thumb[i] = pixels[pos];
            if (k >= 245) glare++;
            else {
                if (pixels[pos+1] < 245) edge += Math.abs(k - pixels[pos+1]);
                if (pixels[pos+w] < 245) edge += Math.abs(k - pixels[pos+w]);
            }
        }
        r.quality = Math.round(edge / 80f - glare / 2f);
        r.clipped = Math.round(100f * glare / 80);
        return r;
    }

    Result detect() {
        Result r = null;
        if (previous != null) {
            float[] p = previous;
            r = fit(Math.round((p[0]+p[2]+p[4]+p[6])/4), Math.round((p[1]+p[3]+p[5]+p[7])/4),
                    (int) distance(p, 0, 2));
        }
        if (r == null) r = fit(w / 2, h / 2, Math.round(Math.min(w, h / 1.4f) * .68f));
        previous = r == null ? null : r.corners;
        return r;
    }
}
