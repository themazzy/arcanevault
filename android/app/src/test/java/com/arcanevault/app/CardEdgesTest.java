package com.arcanevault.app;

import static org.junit.Assert.*;
import org.junit.Test;

public class CardEdgesTest {
    private final CardEdges detector = new CardEdges(256, 554);

    private void draw(int bg, int rim, int shift, boolean glare) {
        int[] pixels = detector.luminance();
        for (int y = 0; y < 554; y++) {
            for (int x = 0; x < 256; x++) {
                int inset = Math.min(Math.min(x-53-shift, 202+shift-x), Math.min(y-172, 381-y));
                int gray = inset < 0 ? bg : inset < 6 ? rim : 110 + (x * y % 60);
                if (glare && Math.abs(x - .3*y - 45) < 11) gray = 255;
                pixels[y*256+x] = gray;
            }
        }
    }

    private void check(int shift) {
        CardEdges.Result r = detector.detect();
        assertNotNull(r);
        assertArrayEquals(new float[]{53+shift,172, 202+shift,172, 202+shift,381, 53+shift,381},
                          r.corners, 5f);
        assertEquals(80, r.thumb.length);
        assertTrue(r.support >= Math.round(100 * CardEdges.MIN_SUPPORT));
    }

    @Test public void tracksGlareThenReleasesAnEmptyTable() {
        draw(145, 18, 0, true);
        check(0);
        draw(145, 18, 6, true);
        check(6);
        java.util.Arrays.fill(detector.luminance(), 130);
        assertNull(detector.detect());
    }

    @Test public void supportsLowContrastRims() {
        draw(25, 19, 0, false);
        check(0);
    }

    @Test public void rejectsHorizontalGrain() {
        int[] pixels = detector.luminance();
        for (int i = 0; i < pixels.length; i++) pixels[i] = 100 + (i / 256 % 31);
        assertNull(detector.detect());
    }

    private void sleeve(int cx, int cy, double angle) {
        double c = Math.cos(angle), s = Math.sin(angle);
        int[] pixels = detector.luminance();
        for (int y = 0; y < 554; y++) {
            for (int x = 0; x < 256; x++) {
                double u = (x-cx)*c + (y-cy)*s;
                double v = (y-cy)*c - (x-cx)*s;
                double edge = Math.min(60 - Math.abs(u), 84 - Math.abs(v));
                if (edge < -4) continue;
                pixels[y*256+x] = edge < 0 ? 205 : edge < 5 ? 24 : 100 + x*y % 55;
            }
        }
    }

    @Test public void fitsTheTiltedTopCardAndReacquiresAfterRemoval() {
        int[] pixels = detector.luminance();
        java.util.Arrays.fill(pixels, 135);
        sleeve(138, 303, 0);
        sleeve(139, 286, .03);
        sleeve(134, 271, .04);
        int[] lower = pixels.clone();
        sleeve(126, 255, .1);
        for (int i = 0; i < 2; i++) {
            CardEdges.Result top = detector.detect();
            assertNotNull(top);
            assertTrue(top.layered);
            assertArrayEquals(new float[]{75,165, 194,177, 177,345, 58,333}, top.corners, 5f);
        }
        System.arraycopy(lower, 0, pixels, 0, pixels.length);
        CardEdges.Result next = detector.detect();
        assertNotNull(next);
        assertArrayEquals(new float[]{77,185, 197,189, 191,357, 71,353}, next.corners, 5f);
    }

    private void darkCard(int left, int top) {
        int[] pixels = detector.luminance();
        for (int y = 0; y < 210; y++) {
            for (int x = 0; x < 150; x++) {
                boolean rim = x < 6 || x >= 144 || y < 6 || y >= 195;
                pixels[(top+y)*256+left+x] = rim ? 13 : 100 + x*y % 55;
            }
        }
    }

    @Test public void separatesTouchingBlackBordersAndTracksTheNextCard() {
        int[] pixels = detector.luminance();
        java.util.Arrays.fill(pixels, 90);
        darkCard(60, 178);
        darkCard(54, 170);
        int[] lower = pixels.clone();
        darkCard(48, 162);
        CardEdges.Result top = detector.detect();
        assertNotNull(top);
        assertArrayEquals(new float[]{48,162, 197,162, 197,371, 48,371}, top.corners, 4f);
        assertTrue(top.layered);
        System.arraycopy(lower, 0, pixels, 0, pixels.length);
        CardEdges.Result next = detector.detect();
        assertNotNull(next);
        assertArrayEquals(new float[]{54,170, 203,170, 203,379, 54,379}, next.corners, 4f);
    }

    @Test public void rejectsSpuriousEdgesInNoise() {
        java.util.Random random = new java.util.Random(42);
        int[] pixels = detector.luminance();
        for (int frame = 0; frame < 10; frame++) {
            for (int i = 0; i < pixels.length; i++) pixels[i] = 45 + random.nextInt(160);
            assertNull(detector.detect());
        }
    }
}
