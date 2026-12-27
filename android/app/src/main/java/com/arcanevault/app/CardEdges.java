package com.arcanevault.app;

/** Detector for an upright card in the live preview. All coordinates are
 * relative to the visible, rotated crop, never the sensor's padded buffer. */
final class CardEdges {
    static final class Result {
        final float[] corners;
        final int[] thumb = new int[80];
        int support, clipped, quality;
        boolean layered;
        Result(float[] corners) { this.corners = corners; }
    }

    private static final int ROWS = 21;
    private static final class Line {
        float intercept, slope, score, support;
    }

    private static final int CANDIDATES = 6;
    private static final class Sides {
        int count;
        boolean layered;
        final Line[] lines = new Line[CANDIDATES];
        void shiftOrigin(int delta) {
            for (int i = 0; i < count; i++) lines[i].intercept += lines[i].slope * delta;
        }

        Sides() {
            for (int i = 0; i < lines.length; i++) lines[i] = new Line();
        }
    }

    private final Sides lefts = new Sides(), rights = new Sides();
    private final Sides tops = new Sides(), bottoms = new Sides();
    private final int[] offsets = new int[37 * ROWS];
    private final Line[] peaks;
    private final int w, h;
    private final int[] pixels;
    private final float[] votes;
    private float[] previous;

    CardEdges(int width, int height) {
        w = width;
        h = height;
        peaks = new Line[Math.max(w, h)];
        for (int i = 0; i < peaks.length; i++) peaks[i] = new Line();
        pixels = new int[w * h];
        votes = new float[ROWS * Math.max(w, h)];
    }

    int[] luminance() { return pixels; }

    // One bounded vote per scanline keeps a bright reflection crossing
    // a few rows from outweighing a longer, lower contrast border.
    private void side(Sides out, boolean vertical, int sign, int cx, int cy, int span) {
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
        // A stack can have several strong parallel edges. Retain separated
        // peaks so the other three borders can resolve which card they fit.
        int first = Math.max(5, extent / 5);
        int last = Math.min((int)(extent * .76f), sign > 0 ? limit - center - 5 : center - 5);
        for (int tilt = -18; tilt <= 18; tilt++) {
            for (int i = 0; i < ROWS; i++) {
                offsets[(tilt + 18) * ROWS + i] = i * limit + Math.round((i - 10) * radius * tilt / 500f);
            }
        }
        for (int d = first; d <= last; d++) {
            int at = center + sign * d;
            Line best = peaks[d];
            best.score = 0;
            for (int tilt = -18; tilt <= 18; tilt++) {
                int start = (tilt + 18) * ROWS;
                float total = 0;
                for (int i = 0; i < ROWS; i++) {
                    int pos = at + offsets[start + i];
                    if (pos >= i * limit && pos < (i+1) * limit) total += votes[pos];
                }
                float support = total / ROWS;
                float score = support + .12f * d / extent;
                if (support >= .57f && score > best.score) {
                    best.intercept = sign * d;
                    best.slope = tilt / 50f;
                    best.support = support;
                    best.score = score;
                }
            }
        }
        out.count = 0;
        out.layered = false;
        int rims = 0;
        while (out.count < CANDIDATES) {
            int peak = -1;
            for (int i = first; i <= last; i++) {
                if (peaks[i].score > 0 && (peak < 0 || peaks[i].score > peaks[peak].score)) peak = i;
            }
            if (peak < 0) break;
            Line line = out.lines[out.count++];
            line.intercept = peaks[peak].intercept;
            line.slope = peaks[peak].slope;
            line.support = peaks[peak].support;
            // Repeated pale-to-dark rims on this side are evidence of
            // overlapping sleeved cards. Check actual contrast, since
            // printed horizontal rules also have high line support.
            int pale = 0;
            for (int i = 0; i < ROWS; i++) {
                int row = (vertical ? cy : cx) + Math.round((i - 10) * radius / 10f);
                int v = center + Math.round(line.intercept + (i - 10) * radius * line.slope / 10f);
                if (row < 0 || row >= (vertical ? h : w) || v < 2 || v >= limit-2) continue;
                int p = (vertical ? row * w : row) + v * stride;
                if (pixels[p-2*step] > 145 && pixels[p+2*step] < 95) pale++;
            }
            if (pale >= 7 && ++rims >= 2) out.layered = true;
            for (int i = Math.max(first, peak-5); i <= Math.min(last, peak+5); i++) peaks[i].score = 0;
        }
    }

    private static void cross(float[] q, int i, Line a, Line b, int cx, int cy) {
        float x = (a.intercept + a.slope * b.intercept) / (1 - a.slope * b.slope);
        q[i] = cx + x;
        q[i + 1] = cy + b.intercept + b.slope * x;
    }

    private static double distance(float[] q, int a, int b) {
        return Math.hypot(q[a] - q[b], q[a + 1] - q[b + 1]);
    }

    // Check near the ends too. An exposed strip of a lower card can
    // have full support across the middle but seldom meets both corners.
    private float border(float[] q, int a, int b, int step, boolean layered) {
        float total = 0;
        for (int i = 1; i < 20; i++) {
            int x = Math.round(q[a] + (q[b] - q[a]) * i / 20);
            int y = Math.round(q[a+1] + (q[b+1] - q[a+1]) * i / 20);
            if (x < 3 || y < 3 || x >= w-3 || y >= h-3) continue;
            int pos = y*w+x;
            int inside = pixels[pos+2*step], outside = pixels[pos-2*step];
            if (inside < 90 && outside - inside > 12) total += 1;
            else if (layered && outside - inside > 30 && inside < 235) total += .85f;
            else if (inside < 60 && outside < 50) total += .55f;
        }
        return total / 19;
    }

    private Result fit(int cx, int cy, int span) {
        side(lefts, true, -1, cx, cy, span);
        if (lefts.count == 0) return null;
        side(rights, true, 1, cx, cy, span);
        if (rights.count == 0) return null;
        int roughWidth = Math.round(rights.lines[0].intercept - lefts.lines[0].intercept);
        if (roughWidth < Math.min(w, h / 1.4) * .32) return null;
        int midX = cx + Math.round((lefts.lines[0].intercept + rights.lines[0].intercept) / 2);
        side(tops, false, -1, midX, cy, roughWidth);
        if (tops.count == 0) return null;
        side(bottoms, false, 1, midX, cy, roughWidth);
        if (bottoms.count == 0) return null;
        tops.shiftOrigin(cx - midX);
        bottoms.shiftOrigin(cx - midX);

        // A lower sleeve can have stronger contrast than the top card.
        // On repeated rims, saturate the vote and favor four edges with
        // consistent rotation, parallelism and the 63:88 card proportions.
        boolean layered = bottoms.layered || tops.layered || lefts.layered || rights.layered;
        float cap = layered ? .78f : 1f;
        float geometry = layered ? 1.8f : 1f;
        float[] q = new float[8], best = new float[8];
        double bestScore = -1;
        float support = 0;
        for (int i=0; i<lefts.count; i++) for (int j=0; j<rights.count; j++) {
            Line left = lefts.lines[i], right = rights.lines[j];
            float width = right.intercept - left.intercept;
            if (width < Math.min(w, h / 1.4) * .32 || Math.abs(left.slope - right.slope) > .26f) continue;
            for (int k=0; k<tops.count; k++) for (int m=0; m<bottoms.count; m++) {
                Line top = tops.lines[k], bottom = bottoms.lines[m];
                float height = bottom.intercept - top.intercept;
                float tilt = Math.abs(left.slope + right.slope + top.slope + bottom.slope);
                if (tilt > .46f || Math.abs(top.slope-bottom.slope) > .26f ||
                    width < .56f*height || width > .89f*height) continue;
                cross(q, 0, left, top, cx, cy);
                cross(q, 2, right, top, cx, cy);
                cross(q, 4, right, bottom, cx, cy);
                cross(q, 6, left, bottom, cx, cy);
                boolean visible = true;
                for (int a=0; a<8; a+=2) {
                    if (q[a]<0 || q[a+1]<0 || q[a]>=w || q[a+1]>=h) visible = false;
                }
                if (!visible) continue;
                double ratio = (distance(q,0,2)+distance(q,4,6))/(distance(q,0,6)+distance(q,2,4));
                if (ratio < .62 || ratio > .81) continue;
                double score = Math.min(cap, left.support) + Math.min(cap, right.support)
                    + Math.min(cap, top.support) + Math.min(cap, bottom.support)
                    - geometry * (7*Math.abs(ratio - .716) + tilt
                        + 1.5*(Math.abs(left.slope-right.slope)+Math.abs(top.slope-bottom.slope)))
                    + .25*width/span;
                if (score + 2 <= bestScore) continue;
                score += .5 * (border(q, 0, 2, w, layered) + border(q, 2, 4, -1, layered)
                    + border(q, 4, 6, -w, layered) + border(q, 6, 0, 1, layered));
                if (score <= bestScore) continue;
                bestScore = score;
                System.arraycopy(q,0,best,0,8);
                support = Math.min(Math.min(left.support, right.support), Math.min(top.support, bottom.support));
            }
        }
        // With up to six peaks per side, noise can satisfy the per-line
        // threshold by chance. Require a coherent whole-card score too.
        if (bestScore < 3.8) return null;
        Result result = describe(best, support);
        result.layered = layered;
        return result;
    }

    private Result describe(float[] q, float support) {
        Result r = new Result(q);
        r.support = Math.round(100 * support);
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
