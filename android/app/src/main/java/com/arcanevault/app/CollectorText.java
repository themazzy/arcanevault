package com.arcanevault.app;

/** Pure helpers for the collector strip ML Kit reads. No Android types. */
final class CollectorText {
    static final int WIDTH = 480;
    static final int HEIGHT = 192;

    private CollectorText() {}

    /**
     * Port of collectorStrip.js normalizeStrip, byte for byte: stretch the
     * strip to full contrast and turn light-on-dark text dark-on-light. Null
     * when the strip is too flat to hold text; the web side then falls back
     * to its own strip, exactly as it does for an unusable native strip.
     */
    static byte[] normalize(byte[] gray) {
        if (gray == null || gray.length != WIDTH * HEIGHT) return null;
        int[] hist = new int[256];
        for (byte v : gray) hist[v & 255]++;
        int lo = percentile(hist, gray.length, .04), hi = percentile(hist, gray.length, .985);
        if (hi - lo < 24) return null;
        boolean invert = percentile(hist, gray.length, .5) < 128;
        byte[] out = new byte[gray.length];
        for (int i = 0; i < gray.length; i++) {
            double value = (double)((gray[i] & 255) - lo) * 255 / (hi - lo);
            if (invert) value = 255 - value;
            out[i] = (byte)Math.round(Math.max(0, Math.min(255, value)));
        }
        return out;
    }

    private static int percentile(int[] hist, int total, double q) {
        int count = 0;
        for (int i = 0; i < 256; i++) {
            count += hist[i];
            if (count >= total * q) return i;
        }
        return 255;
    }
}
