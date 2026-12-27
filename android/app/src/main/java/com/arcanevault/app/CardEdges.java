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

    // Shape limits, tuned with the trained rim model on simulated photos
    // (scripts/camerax-edges): a card tilted up to 45 degrees narrows its
    // far edge, so the sides can differ in slope and the outline can come
    // out squarer than 63:88. Scores are lower with learned votes too.
    private static final float SLOPE_GAP = .6f;
    private static final double MIN_SCORE = 2.8;
    private static final float MIN_SUPPORT = .35f;
    private static final double MAX_RATIO = 1.0;
    private static final float MAX_WIDTH = 1.2f;
    private static final double RATIO_PENALTY = 7, SLOPE_PENALTY = .6;
    // A flat stretch can't be a rim; skip it before running the model.
    private static final int MIN_STEP = 4;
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
            for (int v = 9; v < limit - 9; v++) {
                int p = base + v * stride;
                // Learned rim score over nine samples across the border.
                if (Math.abs(pixels[p - 2 * step] - pixels[p + 2 * step]) < MIN_STEP) continue;
                votes[i * limit + v] = rim(p, step);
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
                if (support >= MIN_SUPPORT && score > best.score) {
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

    private final float[] sample = new float[11];
    private final float[] hidden = new float[EdgeModel.HIDDEN];

    /** Probability that pixel p is the card's outer edge, with `step`
     * pointing from outside to inside. EdgeModel was trained on 1.8 million
     * labelled border profiles from simulated photos (glare, sleeves, dark
     * mats, stacks, tilt), so a white border, a full-art edge or a
     * glare-washed rim count as well as a dark rim on a light table. */
    float rim(int p, int step) {
        float mean = 0;
        for (int k = 0; k < 9; k++) mean += sample[k] = pixels[p + (k - 4) * 2 * step];
        mean /= 9;
        float var = 0;
        for (int k = 0; k < 9; k++) var += (sample[k] - mean) * (sample[k] - mean);
        float sd = (float) Math.sqrt(var / 9);
        for (int k = 0; k < 9; k++) sample[k] = (sample[k] - mean) / (sd + 8);
        sample[9] = mean / 255;
        sample[10] = sd / 64;
        float logit = EdgeModel.B2;
        for (int j = 0; j < EdgeModel.HIDDEN; j++) {
            float v = EdgeModel.B1[j];
            for (int k = 0; k < 11; k++) v += EdgeModel.W1[j * 11 + k] * sample[k];
            if (v > 0) logit += v * EdgeModel.W2[j];
        }
        return 1 / (1 + (float) Math.exp(-logit));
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
    private float border(float[] q, int a, int b, int step) {
        float total = 0;
        for (int i = 1; i < 20; i++) {
            int x = Math.round(q[a] + (q[b] - q[a]) * i / 20);
            int y = Math.round(q[a+1] + (q[b+1] - q[a+1]) * i / 20);
            if (x < 9 || y < 9 || x >= w-9 || y >= h-9) continue;
            total += rim(y*w+x, step);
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
            if (width < Math.min(w, h / 1.4) * .32 || Math.abs(left.slope - right.slope) > SLOPE_GAP) continue;
            for (int k=0; k<tops.count; k++) for (int m=0; m<bottoms.count; m++) {
                Line top = tops.lines[k], bottom = bottoms.lines[m];
                float height = bottom.intercept - top.intercept;
                float tilt = Math.abs(left.slope + right.slope + top.slope + bottom.slope);
                if (tilt > .46f || Math.abs(top.slope-bottom.slope) > SLOPE_GAP ||
                    width < .56f*height || width > MAX_WIDTH*height) continue;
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
                if (ratio < .62 || ratio > MAX_RATIO) continue;
                double score = Math.min(cap, left.support) + Math.min(cap, right.support)
                    + Math.min(cap, top.support) + Math.min(cap, bottom.support)
                    - geometry * (RATIO_PENALTY*Math.abs(ratio - .716) + tilt
                        + SLOPE_PENALTY*(Math.abs(left.slope-right.slope)+Math.abs(top.slope-bottom.slope)))
                    + .25*width/span;
                if (score + 2 <= bestScore) continue;
                score += .5 * (border(q, 0, 2, w) + border(q, 2, 4, -1)
                    + border(q, 4, 6, -w) + border(q, 6, 0, 1));
                if (score <= bestScore) continue;
                bestScore = score;
                System.arraycopy(q,0,best,0,8);
                support = Math.min(Math.min(left.support, right.support), Math.min(top.support, bottom.support));
            }
        }
        // With up to six peaks per side, noise can satisfy the per-line
        // threshold by chance. Require a coherent whole-card score too.
        if (bestScore < MIN_SCORE) return null;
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
