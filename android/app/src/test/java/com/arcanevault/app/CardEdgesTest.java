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
        assertTrue(r.support >= 57);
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
}
